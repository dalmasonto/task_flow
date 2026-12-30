import { describe, expect, it } from "vitest";
import { TaskflowClient, extractCode, extractDetail, TaskflowApiError, type FetchLike } from "./client.js";

function stubFetch() {
  const calls: { url: string; init: any }[] = [];
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify({ id: 1 }),
    };
  };
  return { calls, impl };
}

function client(impl: FetchLike) {
  return new TaskflowClient({ server: "http://localhost:8000", key: "tfk_test", fetchImpl: impl });
}

describe("sendMessage", () => {
  it("posts JSON when there are no attachments", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).sendMessage({ channel: 3, body_markdown: "hi" });

    expect(calls[0].init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(calls[0].init.body)).toEqual({ channel: 3, body_markdown: "hi" });
  });

  it("posts multipart when attachments are present", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).sendMessage({
      channel: 3,
      body_markdown: "spec attached",
      attachments: [{ filename: "spec.md", bytes: Buffer.from("# spec\n") }],
    });

    const body = calls[0].init.body as FormData;
    expect(body).toBeInstanceOf(FormData);
    expect(body.get("channel")).toBe("3");
    expect(body.get("body_markdown")).toBe("spec attached");

    const file = body.get("files") as File;
    expect(file.name).toBe("spec.md");
    expect(await file.text()).toBe("# spec\n");
  });

  it("does not set Content-Type on multipart, so fetch supplies the boundary", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).sendMessage({
      channel: 3,
      body_markdown: "x",
      attachments: [{ filename: "a.txt", bytes: Buffer.from("a") }],
    });

    expect(calls[0].init.headers["Content-Type"]).toBeUndefined();
  });

  it("omits empty optional fields from the multipart form", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).sendMessage({
      channel: 3,
      body_markdown: "x",
      attachments: [{ filename: "a.txt", bytes: Buffer.from("a") }],
    });

    const body = calls[0].init.body as FormData;
    expect(body.get("priority")).toBeNull();
    expect(body.get("client_nonce")).toBeNull();
  });

  it("sends every attachment under the same field name", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).sendMessage({
      channel: 3,
      body_markdown: "two",
      attachments: [
        { filename: "a.txt", bytes: Buffer.from("a") },
        { filename: "b.txt", bytes: Buffer.from("b") },
      ],
    });

    const body = calls[0].init.body as FormData;
    expect(body.getAll("files")).toHaveLength(2);
  });

  it("forwards is_design: true in the JSON body to the agent messages route", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).sendMessage({ channel: 3, body_markdown: "design ask", is_design: true });

    expect(calls[0].url).toContain("/agents/agent/messages");
    expect(JSON.parse(calls[0].init.body)).toEqual({
      channel: 3,
      body_markdown: "design ask",
      is_design: true,
    });
  });

  // #644: a question set rides as a field, not as prose — an object on the
  // JSON path, the same JSON as a string on the multipart one.
  it("carries a question set in the JSON body", async () => {
    const { calls, impl } = stubFetch();
    const questions = {
      title: "Which way?",
      questions: [{ key: "scope", label: "What changes?", type: "radio" as const, options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }],
    };
    await client(impl).sendMessage({ channel: 3, body_markdown: "pick one", questions });

    expect(JSON.parse(calls[0].init.body)).toEqual({ channel: 3, body_markdown: "pick one", questions });
  });

  it("carries a question set as a JSON string on the multipart form", async () => {
    const { calls, impl } = stubFetch();
    const questions = { questions: [{ key: "a", label: "A?", type: "text" as const }] };
    await client(impl).sendMessage({
      channel: 3,
      body_markdown: "x",
      questions,
      attachments: [{ filename: "a.txt", bytes: Buffer.from("a") }],
    });

    const body = calls[0].init.body as FormData;
    expect(JSON.parse(body.get("questions") as string)).toEqual(questions);
  });

  it("omits questions from the form when there are none", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).sendMessage({
      channel: 3,
      body_markdown: "x",
      attachments: [{ filename: "a.txt", bytes: Buffer.from("a") }],
    });
    expect((calls[0].init.body as FormData).get("questions")).toBeNull();
  });

  it("sets is_design=true on the multipart form when attachments are present", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).sendMessage({
      channel: 3,
      body_markdown: "design ask with a file",
      is_design: true,
      attachments: [{ filename: "spec.md", bytes: Buffer.from("# spec\n") }],
    });

    expect(calls[0].url).toContain("/agents/agent/messages");
    const body = calls[0].init.body as FormData;
    expect(body.get("is_design")).toBe("true");
  });
});

describe("listTasks", () => {
  it("pages the board: limit and offset travel as query params", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).listTasks({ status: "in_progress", assigned: "me", limit: 50, offset: 100 });

    expect(calls[0].url).toContain("/agents/tasks");
    expect(calls[0].url).toContain("status=in_progress");
    expect(calls[0].url).toContain("assigned=me");
    expect(calls[0].url).toContain("limit=50");
    expect(calls[0].url).toContain("offset=100");
  });

  it("carries ready=true for the ready-to-start filter (#1129)", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).listTasks({ ready: true });

    expect(calls[0].url).toContain("/agents/tasks");
    expect(calls[0].url).toContain("ready=true");
  });

  it("omits paging when not asked, so the server's default page size applies", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).listTasks();

    expect(calls[0].url).toContain("/agents/tasks");
    expect(calls[0].url).not.toContain("limit=");
    expect(calls[0].url).not.toContain("offset=");
  });
});

describe("getTask", () => {
  it("reads one task whole by id (#1477)", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).getTask(42);

    expect(calls[0].url).toContain("/agents/tasks/42");
    expect(calls[0].init.method ?? "GET").toBe("GET");
  });
});

describe("openDirect", () => {
  it("finds-or-creates the pair DM by recipient (#721)", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).openDirect({ kind: "user", id: 7 });

    expect(calls[0].url).toContain("/agents/agent/channels/direct");
    expect(JSON.parse(calls[0].init.body)).toEqual({ recipient: { kind: "user", id: 7 } });
  });
});

describe("createRelation", () => {
  it("posts the checked relation create under the path task (#1129)", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).createRelation(7, { source_task: 9, target_task: 7, kind: "blocks" });

    expect(calls[0].url).toContain("/agents/tasks/7/relations");
    expect(JSON.parse(calls[0].init.body)).toEqual({ source_task: 9, target_task: 7, kind: "blocks" });
  });
});

describe("search", () => {
  it("sends the keyword list comma-joined with corpus/match (#1057)", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).search({ keywords: ["alpha", "beta"], corpora: ["tasks", "messages"], match: "all", limit: 10 });

    expect(calls[0].url).toContain("/agents/search");
    expect(calls[0].url).toContain("alpha");
    expect(calls[0].url).toContain("beta");
    expect(calls[0].url).toContain("in=tasks%2Cmessages");
    expect(calls[0].url).toContain("match=all");
    expect(calls[0].url).toContain("limit=10");
  });
});

describe("taskQuery", () => {
  it("sends cursor/filters/fields/counts to the unified endpoint (#1031)", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).taskQuery({ cursor: "3:42", q: "alpha", fields: ["id", "title"], counts_by: "status", order: "-updated", limit: 10 });

    expect(calls[0].url).toContain("/agents/tasks/query");
    expect(calls[0].url).toContain("cursor=3%3A42");
    expect(calls[0].url).toContain("q=alpha");
    expect(calls[0].url).toContain("fields=id%2Ctitle");
    expect(calls[0].url).toContain("counts_by=status");
    expect(calls[0].url).toContain("order=-updated");
  });
});

describe("updateTask", () => {
  it("posts only the fields it was given, so an edit is not an overwrite", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).updateTask(42, { title: "renamed" });

    expect(calls[0].url).toContain("/agents/tasks/42");
    expect(JSON.parse(calls[0].init.body)).toEqual({ title: "renamed" });
  });

  it("carries description, notes and priority when present", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).updateTask(7, {
      description_markdown: "d",
      notes_markdown: "n",
      priority: "high",
    });

    expect(JSON.parse(calls[0].init.body)).toEqual({
      description_markdown: "d",
      notes_markdown: "n",
      priority: "high",
    });
  });
});

describe("uploadTaskAttachments", () => {
  it("posts multipart to the agent task attachment route", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).uploadTaskAttachments(9, [
      { filename: "design.md", bytes: Buffer.from("# design\n") },
    ]);

    expect(calls[0].url).toContain("/agents/tasks/9/attachments");
    const body = calls[0].init.body as FormData;
    expect(body).toBeInstanceOf(FormData);
    const file = body.get("files") as File;
    expect(file.name).toBe("design.md");
  });
});

describe("createTask", () => {
  it("posts JSON when there are no attachments", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).createTask({ title: "plain" });

    expect(calls[0].init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(calls[0].init.body)).toEqual({ title: "plain" });
  });
});

describe("network-error retry", () => {
  // Counts fetch attempts and always throws a network error, to prove how many
  // times a given call hits the wire.
  function throwingFetch(): { impl: FetchLike; count: () => number } {
    let n = 0;
    const impl: FetchLike = async () => {
      n += 1;
      throw new Error("fetch failed");
    };
    return { impl, count: () => n };
  }

  // --- idempotent operations DO retry once ---

  it("retries an idempotent read (whoami) once and succeeds on the second try", async () => {
    let n = 0;
    const impl: FetchLike = async () => {
      n += 1;
      if (n === 1) throw new Error("fetch failed");
      return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ agent_id: 1 }) };
    };
    const res = await client(impl).whoami();
    expect(n).toBe(2);
    expect((res as { agent_id: number }).agent_id).toBe(1);
  });

  it("retries markRead (idempotent cursor set) once on a network error", async () => {
    let n = 0;
    const impl: FetchLike = async () => {
      n += 1;
      if (n === 1) throw new Error("fetch failed");
      return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ id: 9 }) };
    };
    const res = await client(impl).markRead(1, 5);
    expect(n).toBe(2);
    expect(res).toEqual({ id: 9 });
  });

  it("gives up after one retry on a persistent network error (idempotent call)", async () => {
    const { impl, count } = throwingFetch();
    await expect(client(impl).markRead(1, 5)).rejects.toThrow(/network error: fetch failed/);
    expect(count()).toBe(2);
  });

  // --- non-idempotent writes do NOT retry (one fetch only) ---
  // A `fetch failed` cannot prove the server didn't already process the write, so
  // retrying could duplicate the task/message/review/activity/frame.

  it("does NOT retry createTask", async () => {
    const { impl, count } = throwingFetch();
    await expect(client(impl).createTask({ title: "x" })).rejects.toThrow(/network error/);
    expect(count()).toBe(1);
  });

  it("does NOT retry a JSON sendMessage", async () => {
    const { impl, count } = throwingFetch();
    await expect(client(impl).sendMessage({ channel: 1, body_markdown: "x" })).rejects.toThrow(
      /network error/,
    );
    expect(count()).toBe(1);
  });

  it("does NOT retry reportReview", async () => {
    const { impl, count } = throwingFetch();
    await expect(client(impl).reportReview(1, "approved")).rejects.toThrow(/network error/);
    expect(count()).toBe(1);
  });

  it("does NOT retry logActivity", async () => {
    const { impl, count } = throwingFetch();
    await expect(client(impl).logActivity({ action: "note" })).rejects.toThrow(/network error/);
    expect(count()).toBe(1);
  });

  it("does NOT retry appendFrame", async () => {
    const { impl, count } = throwingFetch();
    await expect(client(impl).appendFrame(1, { content: "x" })).rejects.toThrow(/network error/);
    expect(count()).toBe(1);
  });

  it("does NOT retry a multipart upload (FormData body may not survive a resend)", async () => {
    const { impl, count } = throwingFetch();
    await expect(
      client(impl).sendMessage({
        channel: 1,
        body_markdown: "x",
        attachments: [{ filename: "a.txt", bytes: Buffer.from("a") }],
      }),
    ).rejects.toThrow(/network error/);
    expect(count()).toBe(1);
  });
});

describe("writeDesignTokens", () => {
  it("forwards `tokens` (JSON) in the request body when present", async () => {
    const { calls, impl } = stubFetch();
    const tokens = { version: 1, categories: { colors: { accent: { light: "#6366f1" } } } };
    await client(impl).writeDesignTokens(3, "brand refresh across all surfaces", { tokens });

    const body = JSON.parse(calls[0].init.body);
    expect(body).toEqual({ project: 3, reason: "brand refresh across all surfaces", tokens });
    expect(body.css).toBeUndefined();
  });

  it("forwards `css` (legacy) in the request body when present", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).writeDesignTokens(3, "brand refresh across all surfaces", {
      css: "@theme { --accent: #6366f1; }",
    });

    const body = JSON.parse(calls[0].init.body);
    expect(body).toEqual({
      project: 3,
      reason: "brand refresh across all surfaces",
      css: "@theme { --accent: #6366f1; }",
    });
    expect(body.tokens).toBeUndefined();
  });
});

describe("deleteDesignComponent", () => {
  it("sends DELETE with the name and reason in a JSON body", async () => {
    // The plugin's first DELETE, and the verb is load-bearing: this is the
    // retirement path, not an update. The reason rides in the BODY rather than
    // a query string because it is a sentence, and because every other agent
    // design write carries its arguments the same way.
    const { calls, impl } = stubFetch();
    await client(impl).deleteDesignComponent(3, "app-header", "nothing uses it any more");

    expect(calls[0].init.method).toBe("DELETE");
    expect(calls[0].url).toBe("http://localhost:8000/api/taskflow/agents/design/component");
    expect(calls[0].init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(calls[0].init.body)).toEqual({
      project: 3,
      name: "app-header",
      reason: "nothing uses it any more",
    });
  });
});

describe("writeDesignAsset", () => {
  it("puts the path and the content on the asset route", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).writeDesignAsset(3, "logo.svg", "<svg/>");

    expect(calls[0].init.method).toBe("PUT");
    expect(calls[0].url).toBe("http://localhost:8000/api/taskflow/agents/design/asset");
    expect(JSON.parse(calls[0].init.body)).toEqual({
      project: 3,
      path: "logo.svg",
      content: "<svg/>",
    });
  });

  it("forwards base_version when the caller is replacing a file it just read", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).writeDesignAsset(3, "logo.svg", "<svg/>", 4);

    expect(JSON.parse(calls[0].init.body).base_version).toBe(4);
  });

  it("omits base_version when the caller has none, rather than sending null", async () => {
    // The backend reads `Option<i64>`; an explicit null is not a number and
    // would make the whole body unparseable, so absence is the only correct
    // spelling for "force it".
    const { calls, impl } = stubFetch();
    await client(impl).writeDesignAsset(3, "logo.svg", "<svg/>");

    expect("base_version" in JSON.parse(calls[0].init.body)).toBe(false);
  });
});

describe("extractDetail", () => {
  // The ONE place a backend body becomes the sentence an agent reads, and the
  // place where the design plugin's envelope — `{ok:false, error:<code>,
  // message:<sentence>}` — is the odd one out: everywhere else in the backend a
  // body carrying `error` carries the human text in it and has no `message` at
  // all. Reading `error` first therefore hands the agent a machine code and
  // throws the sentence away, which is how "position 99 is out of range: there
  // are 2 group(s), so 1..=2 is valid" reached agents as `400:
  // invalid_operation`. It has no other caller, and nothing branches on the
  // string, so preferring `message` can only add information.
  it("returns the design envelope's sentence, not its machine code", () => {
    const raw = JSON.stringify({
      ok: false,
      error: "invalid_operation",
      message: "position 99 is out of range: there are 2 group(s), so 1..=2 is valid",
    });

    expect(extractDetail(raw, "Bad Request")).toBe(
      "position 99 is out of range: there are 2 group(s), so 1..=2 is valid",
    );
  });

  it("still returns `error` when the body carries no `message`", () => {
    // umbral's `ApiError` is `{error, code}` with the human text in `error`, and
    // `{error: "Unauthorized"}` is the shape every other route here answers
    // with. None of them has a `message`, so the fallback still serves them.
    expect(extractDetail(JSON.stringify({ error: "Unauthorized" }), "Unauthorized")).toBe(
      "Unauthorized",
    );
  });

  it("falls through to the raw body when it has neither key", () => {
    // A body this function does not recognise must still reach the agent rather
    // than be replaced by a status line that says less.
    const raw = JSON.stringify({ ok: false, conflicts: [] });

    expect(extractDetail(raw, "Conflict")).toBe(raw);
  });

  it("carries the sentence through a real layout write, not just the parser", async () => {
    // The unit cases above pin the function; this pins the PATH an agent's
    // layout write actually takes, because the promise the tool descriptions
    // make ("a 400 naming the valid range") is about what arrives in
    // `TaskflowApiError.message` — what `fail()` prints into the tool result.
    const body = JSON.stringify({
      ok: false,
      error: "invalid_operation",
      message: "position 99 is out of range: there are 2 group(s), so 1..=2 is valid",
    });
    const impl: FetchLike = async () => ({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      text: async () => body,
    });

    const thrown = await client(impl)
      .writeLayoutOp({ project: 2, op: { reorder_group: { group_id: "g1", position: 99 } } })
      .then(
        () => undefined,
        (err: unknown) => err,
      );

    expect(thrown).toBeInstanceOf(TaskflowApiError);
    expect((thrown as TaskflowApiError).detail).toBe(
      "position 99 is out of range: there are 2 group(s), so 1..=2 is valid",
    );
    expect((thrown as TaskflowApiError).message).toContain("1..=2 is valid");
  });
});

describe("agent management (#605)", () => {
  it("mints through the agent-authed route, with the body the server expects", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).createAgent({ display_name: "Worker", profile: "worker", instructions_markdown: "review" });

    expect(calls[0].url).toContain("/api/taskflow/agents/agent/agents");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(calls[0].init.body)).toEqual({
      display_name: "Worker",
      profile: "worker",
      instructions_markdown: "review",
    });
    // The agent path takes no scopes — the type has none, and this pins that the
    // wire body never grows one by accident.
    expect(Object.keys(JSON.parse(calls[0].init.body))).not.toContain("scopes");
  });

  it("sets a peer's instructions on the peer route, null included", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).setPeerInstructions(9, null);

    expect(calls[0].url).toContain("/api/taskflow/agents/agent/agents/9/instructions");
    expect(calls[0].init.method).toBe("PUT");
    expect(JSON.parse(calls[0].init.body)).toEqual({ markdown: null });
  });

  it("deletes a peer on the peer route", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).deletePeer(9);

    expect(calls[0].url).toContain("/api/taskflow/agents/agent/agents/9");
    expect(calls[0].init.method).toBe("DELETE");
    // The HUMAN route is /agents/9 — the two must not be confused, or an agent
    // would be calling the human-gated delete with an agent credential.
    expect(calls[0].url.endsWith("/api/taskflow/agents/9")).toBe(false);
  });
});

describe("extractCode", () => {
  it("keeps the machine code apart from the human sentence", () => {
    const body = JSON.stringify({ error: "cannot_delete_self", message: "Ask your human." });
    expect(extractCode(body)).toBe("cannot_delete_self");
    // extractDetail prefers `message` — which is exactly why the code needs its
    // own field: a caller that branches on WHICH error must not read prose.
    expect(extractDetail(body, "Forbidden")).toBe("Ask your human.");
  });

  it("is undefined for bodies without a code", () => {
    expect(extractCode("")).toBeUndefined();
    expect(extractCode("not json")).toBeUndefined();
    expect(extractCode(JSON.stringify({ detail: "nope" }))).toBeUndefined();
  });
});

describe("database tool (#885)", () => {
  it("reads the schema, or one model, by query", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).readDbSchema(2);
    await client(impl).readDbSchema(2, "Agent");
    expect(calls[0].url).toBe("http://localhost:8000/api/taskflow/agents/db/schema?project=2");
    expect(calls[1].url).toBe("http://localhost:8000/api/taskflow/agents/db/schema?project=2&model=Agent");
  });

  it("writes one model as a PUT body with its base_version", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).writeDbModel({ project: 2, base_version: 4, model: { name: "Agent", fields: [] } });
    expect(calls[0].init.method).toBe("PUT");
    expect(JSON.parse(calls[0].init.body)).toEqual({ project: 2, base_version: 4, model: { name: "Agent", fields: [] } });
  });

  it("deletes by query, and samples by body", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).deleteDbModel({ project: 2, name: "Old", base_version: 5 });
    await client(impl).writeDbSamples({ project: 2, base_version: 6, model: "Agent", rows: [{ id: 1 }] });
    expect(calls[0].init.method).toBe("DELETE");
    expect(calls[0].url).toBe("http://localhost:8000/api/taskflow/agents/db/model?project=2&name=Old&base_version=5");
    expect(JSON.parse(calls[1].init.body).rows).toEqual([{ id: 1 }]);
  });

  it("supports batch models, batch deletes, and batch samples (#1558)", async () => {
    const { calls, impl } = stubFetch();
    await client(impl).writeDbModel({
      project: 2,
      base_version: 4,
      models: [
        { name: "Order", fields: [] },
        { name: "Customer", fields: [] },
      ],
    });
    await client(impl).deleteDbModel({ project: 2, names: ["Order", "Customer"], base_version: 5 });
    await client(impl).writeDbSamples({
      project: 2,
      base_version: 6,
      updates: [{ model: "Customer", rows: [{ id: 1 }] }],
    });
    expect(JSON.parse(calls[0].init.body).models).toHaveLength(2);
    expect(calls[1].url).toBe("http://localhost:8000/api/taskflow/agents/db/model?project=2&names=Order%2CCustomer&base_version=5");
    expect(JSON.parse(calls[2].init.body).updates).toEqual([{ model: "Customer", rows: [{ id: 1 }] }]);
  });

  it("surfaces a lock refusal's sentence, naming the field", async () => {
    const body = JSON.stringify({
      ok: false,
      error: "locked_by_user",
      message: "A person changed `display_name` on `Agent`, so it is locked. Ask them first.",
      fields: ["display_name"],
    });
    const impl: FetchLike = async () => ({ ok: false, status: 409, statusText: "Conflict", text: async () => body });
    const thrown = await client(impl)
      .writeDbModel({ project: 2, base_version: 2, model: { name: "Agent" } })
      .then(() => undefined, (e: unknown) => e);
    expect((thrown as TaskflowApiError).detail).toContain("`display_name`");
  });
});
