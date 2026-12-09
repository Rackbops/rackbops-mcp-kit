import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { describe, expect, it, vi } from "vitest"
import type { ToolCatalogEntry, ToolHandler, ToolServerOptions } from "./index.js"
import {
  buildRegistry,
  createToolServerFactory,
  jsonResult,
  Refusal,
  summaryResult,
  ToolError,
  withContent,
} from "./index.js"

const entry = (name: string): ToolCatalogEntry => ({
  name,
  title: name,
  description: `the ${name} tool`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { n: { type: "integer" } },
  },
  outputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["summary"],
    properties: { summary: { type: "string" } },
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
})
// A tool whose output may carry the deployment's `environment` label.
const labelledEntry = (name: string): ToolCatalogEntry => {
  const e = entry(name)
  const out = e.outputSchema as { properties: Record<string, unknown> }
  return {
    ...e,
    outputSchema: {
      ...e.outputSchema,
      properties: { ...out.properties, environment: { type: "string" } },
    },
  }
}
const contract = [
  ...["ok", "picture", "bad_output", "boom", "tool_error", "unserializable", "long", "guarded"].map(
    entry,
  ),
  ...["env", "env_dup"].map(labelledEntry),
]
const IMG = { type: "image", data: "QUJD", mimeType: "image/png" } as const

interface Ctx {
  who: string
}
class Expected extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retry?: number,
  ) {
    super(message)
  }
}

const handlers: Record<string, ToolHandler<Ctx>> = {
  ok: async (_a, ctx) => ({ summary: `hello ${ctx.who}` }),
  picture: async () =>
    withContent({ summary: "pic" }, [{ type: "image", data: "QUJD", mimeType: "image/png" }]),
  bad_output: async () => ({ summary: 42 }),
  boom: async () => {
    throw new Error("C:\\secret")
  },
  tool_error: async () => {
    throw new ToolError("DUPLICATE", "again", { summary: "stored" })
  },
  unserializable: async (a) => {
    const result: Record<string, unknown> = { summary: "x" }
    if (a.n === 1) result.self = result
    else result.big = 1n
    throw new ToolError("DUPLICATE", "again", result)
  },
  long: async () => {
    throw new Expected("RATE_LIMITED", "x".repeat(400), 7)
  },
  guarded: async () => ({ summary: "ran" }),
  env: async (a) => (a.n === 1 ? withContent({ summary: "e" }, [IMG]) : { summary: "e" }),
  env_dup: async (a) => {
    const stored = a.n === 1 ? "plain" : a.n === 2 ? null : { summary: "stored" }
    throw new ToolError("DUPLICATE", "again", stored)
  },
}

function options(over: Partial<ToolServerOptions<Ctx>> = {}): ToolServerOptions<Ctx> {
  return {
    info: { name: "kit-test", version: "0.0.0" },
    registry: buildRegistry(contract, handlers),
    buildContext: () => ({ who: "world" }),
    mapError: (err) => {
      if (err instanceof Expected)
        return { code: err.code, message: err.message, extra: { retry_after_seconds: err.retry } }
      return undefined
    },
    internalError: "INTERNAL",
    renderResult: (o) => summaryResult(o),
    logger: () => {},
    ...over,
  }
}

async function connect(opts: ToolServerOptions<Ctx>) {
  const server = await createToolServerFactory(opts)({ era: "legacy" })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "t", version: "0" })
  await server.connect(b)
  await client.connect(a)
  return client
}

async function call(
  opts: ToolServerOptions<Ctx>,
  name: string,
  args: Record<string, unknown> = {},
) {
  const client = await connect(opts)
  const res = await client.callTool({ name, arguments: args })
  const text = (res.content as { type: string; text?: string }[])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("")
  return { res, text, body: res.isError ? JSON.parse(text) : undefined }
}

describe("createToolServerFactory", () => {
  it("lists the registry catalog and reports the count to onList", async () => {
    const onList = vi.fn()
    const client = await connect(options({ onList }))
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(contract.map((t) => t.name))
    expect(onList).toHaveBeenCalledWith(contract.length)
  })

  it("answers an unknown tool with INVALID_INPUT", async () => {
    const { body } = await call(options(), "nope")
    expect(body).toEqual({ code: "INVALID_INPUT", message: "Unknown tool: nope" })
  })

  it("answers invalid input with the instance path and the ajv message", async () => {
    const { body } = await call(options(), "ok", { n: "x" })
    expect(body.code).toBe("INVALID_INPUT")
    expect(body.message).toBe("/n must be integer")
    const root = await call(options(), "ok", { extra: 1 })
    expect(root.body.message).toMatch(/^\(root\) must NOT have additional properties/)
  })

  it("answers a refusal from authorize, after validation and before the handler", async () => {
    const authorize = vi.fn(async (_c: Ctx, tool: string) =>
      tool === "guarded" ? new Refusal("ACCESS_DENIED", "no") : undefined,
    )
    const denied = await call(options({ authorize }), "guarded")
    expect(denied.body).toEqual({ code: "ACCESS_DENIED", message: "no" })
    expect((await call(options({ authorize }), "ok")).res.structuredContent).toEqual({
      summary: "hello world",
    })
    authorize.mockClear()
    await call(options({ authorize }), "guarded", { n: "bad" })
    expect(authorize).not.toHaveBeenCalled()
  })

  it("never leaks an unexpected throw's message, and logs it", async () => {
    const logger = vi.fn()
    const { res, text, body } = await call(
      options({ logger, internalError: "UPSTREAM_UNAVAILABLE" }),
      "boom",
    )
    expect(body).toEqual({ code: "UPSTREAM_UNAVAILABLE", message: "Internal error." })
    expect(JSON.stringify(res)).not.toContain("secret")
    expect(text).not.toContain("secret")
    expect(logger).toHaveBeenCalledOnce()
  })

  it("answers output failing its own schema with the configured internal code and an after-run warning", async () => {
    const logger = vi.fn()
    const { body } = await call(
      options({ logger, internalError: "UPSTREAM_UNAVAILABLE" }),
      "bad_output",
    )
    expect(body).toEqual({
      code: "UPSTREAM_UNAVAILABLE",
      message:
        "Internal error after the tool ran: any change it makes may already be saved. Read it back before retrying.",
    })
    expect(logger).toHaveBeenCalledOnce()
  })

  it("answers the refusal buildContext returns, without running the handler", async () => {
    const run = vi.fn(handlers.ok)
    const { body } = await call(
      options({
        registry: buildRegistry(contract, { ...handlers, ok: run }),
        buildContext: () => new Refusal("FORBIDDEN", "Not signed in."),
      }),
      "ok",
    )
    expect(body).toEqual({ code: "FORBIDDEN", message: "Not signed in." })
    expect(run).not.toHaveBeenCalled()
  })

  it("maps expected errors through mapError: extras, and a message cut to 256", async () => {
    const long = await call(options(), "long")
    expect(long.body.code).toBe("RATE_LIMITED")
    expect(long.body.retry_after_seconds).toBe(7)
    expect(long.body.message).toHaveLength(256)
  })

  it("cuts every error message at maxErrorMessage instead", async () => {
    expect((await call(options({ maxErrorMessage: 300 }), "long")).body.message).toHaveLength(300)
    const short = options({ maxErrorMessage: 3 })
    const refuse = () => new Refusal("FORBIDDEN", "Not signed in.")
    const deny = async () => new Refusal("ACCESS_DENIED", "nope nope")
    const cases: [ToolServerOptions<Ctx>, string, Record<string, unknown>, string][] = [
      [short, "nope", {}, "Unk"],
      [{ ...short, buildContext: refuse }, "ok", {}, "Not"],
      [short, "ok", { n: "x" }, "/n "],
      [{ ...short, authorize: deny }, "guarded", {}, "nop"],
      [short, "bad_output", {}, "Int"],
      [short, "tool_error", {}, "aga"],
      [short, "long", {}, "xxx"],
      [short, "boom", {}, "Int"],
    ]
    for (const [opts, tool, args, cut] of cases) {
      expect((await call(opts, tool, args)).body.message, tool).toBe(cut)
    }
  })

  it("refuses a maxErrorMessage that is not a positive integer", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => createToolServerFactory(options({ maxErrorMessage: bad }))).toThrow(
        /maxErrorMessage/,
      )
    }
  })

  it("never lets extra replace the code or the cut message", async () => {
    const mapError = () => ({
      code: "RATE_LIMITED",
      message: "short",
      extra: { code: "OTHER", message: "y".repeat(400), retry_after_seconds: 7 },
    })
    const { body } = await call(options({ mapError }), "long")
    expect(body).toEqual({ code: "RATE_LIMITED", message: "short", retry_after_seconds: 7 })
  })

  it("warns after the tool ran when rendering throws, and not before", async () => {
    const run = vi.fn(handlers.ok)
    const renderResult = () => {
      throw new Error("render bug")
    }
    const opts = options({
      registry: buildRegistry(contract, { ...handlers, ok: run }),
      renderResult,
    })
    const { body } = await call(opts, "ok")
    expect(run).toHaveBeenCalledOnce()
    expect(body).toEqual({
      code: "INTERNAL",
      message:
        "Internal error after the tool ran: any change it makes may already be saved. Read it back before retrying.",
    })
    // A throw before the handler runs (here in buildContext, with the same renderer) is generic.
    const before = await call(
      {
        ...opts,
        buildContext: () => {
          throw new Error("context bug")
        },
      },
      "ok",
    )
    expect(before.body).toEqual({ code: "INTERNAL", message: "Internal error." })
    expect(run).toHaveBeenCalledOnce()
  })

  it("answers a ToolError whose result cannot be serialized with the code and message alone", async () => {
    for (const n of [0, 1]) {
      const logger = vi.fn()
      const { res, body } = await call(options({ logger }), "unserializable", { n })
      expect(res.isError).toBe(true)
      expect(body).toEqual({ code: "DUPLICATE", message: "again" })
      expect(logger).toHaveBeenCalledOnce()
    }
  })

  it("ignores a logger that throws, on every logging path", async () => {
    const logger = () => {
      throw new Error("logger down")
    }
    const unexpected = await call(options({ logger }), "boom")
    expect(unexpected.res.isError).toBe(true)
    expect(unexpected.body.code).toBe("INTERNAL")
    const refused = await call(
      options({ logger, buildContext: () => new Refusal("NOPE", "no") }),
      "ok",
    )
    expect(refused.body).toEqual({ code: "NOPE", message: "no" })
    const dropped = await call(options({ logger }), "unserializable")
    expect(dropped.body).toEqual({ code: "DUPLICATE", message: "again" })
  })

  it("answers the kit's ToolError with its stored result, without mapError", async () => {
    const mapError = vi.fn(() => undefined)
    const dup = await call(options({ mapError }), "tool_error")
    expect(dup.body).toEqual({ code: "DUPLICATE", message: "again", result: { summary: "stored" } })
    expect(mapError).not.toHaveBeenCalled()
  })

  it("labels answers whose output schema declares environment, fresh and stored", async () => {
    const env = options({ environment: "dev" })
    const fresh = await call(env, "env")
    expect(fresh.res.structuredContent).toEqual({ summary: "e", environment: "dev" })
    const pic = await call(env, "env", { n: 1 })
    expect(pic.res.structuredContent).toEqual({ summary: "e", environment: "dev" })
    expect(pic.res.content).toEqual([{ type: "text", text: "e" }, IMG])
    const stored = await call(env, "env_dup")
    expect(stored.body.result).toEqual({ summary: "stored", environment: "dev" })
    // A stored answer that is not an object is passed through as is.
    expect((await call(env, "env_dup", { n: 1 })).body.result).toBe("plain")
    expect((await call(env, "env_dup", { n: 2 })).body.result).toBeNull()
    // A tool whose schema has no environment field is left alone, fresh and stored.
    expect((await call(env, "ok")).res.structuredContent).toEqual({ summary: "hello world" })
    expect((await call(env, "tool_error")).body.result).toEqual({ summary: "stored" })
    // Labelled before rendering, so a JSON text block says the same.
    const json = await call(
      options({ environment: "dev", renderResult: (o) => jsonResult(o) }),
      "env",
    )
    expect(JSON.parse(json.text)).toEqual({ summary: "e", environment: "dev" })
    // Without the option nothing is added.
    expect((await call(options(), "env")).res.structuredContent).toEqual({ summary: "e" })
  })

  it("answers generically when mapError throws or returns the wrong shape", async () => {
    const broken: ToolServerOptions<Ctx>["mapError"][] = [
      () => {
        throw new Error("mapper C:\\secret")
      },
      () => ({ code: "RATE_LIMITED" }) as never,
      () => ({ message: "no code" }) as never,
    ]
    for (const mapError of broken) {
      const logger = vi.fn()
      const { res, body } = await call(options({ mapError, logger }), "long")
      expect(body).toEqual({ code: "INTERNAL", message: "Internal error." })
      expect(JSON.stringify(res)).not.toContain("secret")
      expect(logger).toHaveBeenCalled()
    }
  })

  it("renders through renderResult: text, structured output, image blocks and the tool name", async () => {
    const seen: string[] = []
    const opts = options({
      renderResult: (o, n) => {
        seen.push(n)
        return summaryResult(o)
      },
    })
    const ok = await call(opts, "ok")
    expect(ok.text).toBe("hello world")
    expect(ok.res.structuredContent).toEqual({ summary: "hello world" })
    const pic = await call(opts, "picture")
    expect(pic.res.content).toEqual([
      { type: "text", text: "pic" },
      { type: "image", data: "QUJD", mimeType: "image/png" },
    ])
    expect(pic.res.structuredContent).toEqual({ summary: "pic" })
    expect(seen).toEqual(["ok", "picture"])
  })
})

describe("result helpers", () => {
  it("jsonResult puts JSON text beside the structured output", () => {
    expect(jsonResult({ a: 1 })).toEqual({
      structured: { a: 1 },
      content: [{ type: "text", text: '{"a":1}' }],
    })
  })

  it("summaryResult puts the summary first, then image blocks and extras", () => {
    const img = { type: "image", data: "QQ==", mimeType: "image/png" } as const
    const r = summaryResult(withContent({ summary: "s" }, [img]), [{ type: "text", text: "x" }])
    expect(r.structured).toEqual({ summary: "s" })
    expect(r.content).toEqual([{ type: "text", text: "s" }, img, { type: "text", text: "x" }])
  })
})
