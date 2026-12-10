import assert from "node:assert/strict";
import { test } from "node:test";
import http from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { modelApiAdapter } from "../adapters";
import { sendRouter } from "../modelProxy";
import { Failure, fixture, withFakeRouter } from "./fakeRouter";

test("Chat rejects known unsupported model semantics before contacting Router", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    for (const fields of [{ prompt: { id: "pmpt_required", variables: { topic: "synthetic" } } }, { top_logprobs: 4 }, { logprobs: true }]) {
      const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify({ input: "hello", ...fields }) }, routerBaseUrl);
      assert.equal(response.status, 400);
      assert.match(await response.text(), /請求語意/);
    }
    assert.equal(calls.length, 0);
  }, { choices: [{ message: { content: "hello" }, finish_reason: "stop" }] });
});

for (const stream of [false, true]) test(`Chat projects model options without rejecting Codex access programs or future envelope extensions (${stream})`, async () => {
  const body = { input: "hello", stream, access_programs: { cyber: ["standard"] }, client_metadata: { thread_id: "synthetic" }, future_client_extension: { version: 3 }, temperature: 0.2 };
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify(body) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text()); await response.text();
    assert.deepEqual(calls[0].body, { model: "allowed", messages: [{ role: "user", content: "hello" }], stream, temperature: 0.2 });
  }, stream ? 'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\n' : { choices: [{ message: { content: "hello" }, finish_reason: "stop" }] });
});

test("Responses strips only canonical access programs and preserves unknown upstream extensions", async () => {
  const body = { input: "hello", stream: false, access_programs: { cyber: ["standard"] }, future_upstream_extension: { enabled: true } };
  const original = structuredClone(body);
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("responses").send({ client: "codex", model: "allowed", body, routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal });
    await response.text();
    assert.equal(calls[0].body.access_programs, undefined);
    assert.deepEqual(calls[0].body.future_upstream_extension, body.future_upstream_extension);
    assert.deepEqual(body, original);
  }, { status: "completed", output: [] });
});

for (const adapter of ["chat", "responses"] as const) for (const stream of [false, true]) test(`${adapter} preserves remote namespace grammar bytes (${stream})`, async () => {
  for (const [name, input] of [["apply_patch", "*** Begin Patch ***\n*** Delete File: a\n*** End Patch ***"], ["exec", '```js\ntext("hello")\n```']]) {
    const call = { type: "function_call", id: "f", call_id: "c", name: `remote__${name}`, arguments: JSON.stringify({ input }), status: "completed" };
    const reply = adapter === "responses" ? { status: "completed", output: [call] } : { choices: [{ message: { content: null, tool_calls: [{ id: "c", type: "function", function: { name: `remote__${name}`, arguments: call.arguments } }] }, finish_reason: "tool_calls" }] };
    const wire = adapter === "responses" ? `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: reply })}\n\n` : `data: ${JSON.stringify({ choices: [{ delta: reply.choices![0].message, finish_reason: "tool_calls" }] })}\n\n`;
    await withRouter(async routerBaseUrl => {
      const response = await modelApiAdapter(adapter).send({ client: "codex", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
        body: { input: "hello", stream, tools: [{ type: "namespace", name: "remote", tools: [{ type: "custom", name, format: { type: "text" } }] }] } });
      const raw = await response.text();
      const result = stream ? JSON.parse(raw.match(/event: response.completed\ndata: ([^\n]+)/)![1]).response : JSON.parse(raw);
      assert.equal(result.output[0].input, input);
      assert.equal(result.output[0].namespace, "remote");
    }, stream ? wire : reply);
  }
});

test("Responses rejects an ambiguous upstream custom tool identity", async () => {
  await withRouter(async routerBaseUrl => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify({ input: "hello", stream: false,
      tools: ["a", "b"].map(name => ({ type: "namespace", name, tools: [{ type: "custom", name: "exec" }] })) }) }, routerBaseUrl);
    assert.equal(response.status, 502);
    assert.match(await response.text(), /namespace|識別/);
  }, { status: "completed", output: [{ type: "function_call", name: "exec", call_id: "c", arguments: '{"input":"hello"}' }] });
});

test("Responses rejects conflicting declarations promoted from additional_tools before sending", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify({
      tools: [{ type: "custom", name: "exec", format: { type: "text" } }],
      input: [{ type: "additional_tools", role: "developer", tools: [{ type: "function", name: "exec", parameters: { type: "object" } }] }],
    }) }, routerBaseUrl);
    assert.equal(response.status, 400); assert.match(await response.text(), /識別重複/);
    assert.equal(calls.length, 0);
  }, { status: "completed", output: [] });
});

for (const stream of [false, true]) test(`Codex Responses sends flat function tools and paired history to Router (${stream})`, async () => {
  const tool = { type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec", format: { type: "grammar", syntax: "lark", definition: "start: /[\\s\\S]+/" } }] };
  // Router sees only flat function tools, so its call uses the flat name and has no namespace.
  const upstreamCall = { type: "function_call", id: "f", call_id: "call_exec", name: "functions__exec", arguments: JSON.stringify({ input: 'text("hello")' }), status: "completed" };
  const reply = { status: "completed", output: [upstreamCall] };
  await withRouter(async (routerBaseUrl, calls) => {
    const options = { client: "codex" as const, model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal };
    const first = await modelApiAdapter("responses").send({ ...options, body: { input: "hello", tools: [tool], stream } });
    const raw = await first.text();
    const output = stream ? JSON.parse(raw.match(/event: response.completed\ndata: ([^\n]+)/)![1]).response.output : JSON.parse(raw).output;
    assert.equal(output[0].type, "custom_tool_call");
    const history = { input: [...output, { type: "custom_tool_call_output", call_id: "call_exec", output: [{ type: "input_text", text: "hello" }] }], tools: [tool], stream, tool_choice: { type: "custom", namespace: "functions", name: "exec" } };
    const original = structuredClone(history);
    const second = await modelApiAdapter("responses").send({ ...options, body: history });
    assert.equal(second.status, 200, await second.clone().text()); await second.text();
    assert.equal(output[0].name, "exec");
    assert.equal(output[0].namespace, "functions");
    assert.deepEqual(calls[1].body.input, [
      { type: "function_call", call_id: "call_exec", name: "functions__exec", arguments: JSON.stringify({ input: 'text("hello")' }), status: "completed" },
      { type: "function_call_output", call_id: "call_exec", output: [{ type: "input_text", text: "hello" }] },
    ]);
    assert.deepEqual(calls[1].body.tool_choice, { type: "function", name: "functions__exec" });
    const tools = calls[1].body.tools as Array<{ type: string; name: string; parameters: { properties: { input: { description: string } } } }>;
    assert.deepEqual(tools.map(tool => [tool.type, tool.name]), [["function", "functions__exec"]]);
    assert.match(tools[0].parameters.properties.input.description, /start:/);
    assert.deepEqual(history, original);
  }, stream ? `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: reply })}\n\n` : reply);
});

test("Codex Responses sends an allowed_tools choice with flat names", async () => {
  const tool = { type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec", format: { type: "text" } }] };
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("responses").send({ client: "codex", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: { input: "hello", stream: false, tools: [tool], tool_choice: { type: "allowed_tools", mode: "auto", tools: [{ type: "custom", namespace: "functions", name: "exec" }] } } });
    assert.equal(response.status, 200, await response.clone().text()); await response.text();
    assert.deepEqual(calls[0].body.tool_choice, { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "functions__exec" }] });
  }, { status: "completed", output: [] });
});

for (const stream of [false, true]) test(`Codex Responses unwraps native custom tool input too (${stream})`, async () => {
  const input = JSON.stringify({ code: 'text("hello")' });
  const call = { type: "custom_tool_call", id: "f", call_id: "c", name: "exec", namespace: "functions", input, status: "completed" };
  const result = { status: "completed", output: [call] };
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { ...call, input: "", status: "in_progress" } },
    { type: "response.custom_tool_call_input.delta", item_id: "f", output_index: 0, delta: input },
    { type: "response.custom_tool_call_input.done", item_id: "f", output_index: 0, input },
    { type: "response.output_item.done", output_index: 0, item: call },
    { type: "response.completed", response: result },
  ];
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("responses").send({ client: "codex", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: { input: "hello", stream, tools: [{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec", format: { type: "text" } }] }] } });
    const raw = await response.text();
    const output = stream ? JSON.parse(raw.match(/event: response.completed\ndata: ([^\n]+)/)![1]).response.output : JSON.parse(raw).output;
    assert.equal(output[0].input, 'text("hello")');
    if (stream) {
      const received = raw.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
      assert.equal(received.filter(event => event.type === "response.custom_tool_call_input.delta").map(event => event.delta).join(""), 'text("hello")');
    }
  }, stream ? events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("") : result);
});

test("Codex Chat honors summary none without losing plaintext reasoning on the next turn", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("chat").send({ client: "codex", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: { input: "hello", stream: false, reasoning: { effort: "medium", summary: "none" }, client_metadata: ["opaque"] } });
    const result = await response.json() as { output: Array<Record<string, unknown>> };
    assert.deepEqual(result.output[0].summary, []);
    assert.deepEqual(result.output[0].content, [{ type: "reasoning_text", text: "plan" }]);
    const next = await modelApiAdapter("chat").send({ client: "codex", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: { input: [...result.output, { role: "user", content: "next" }], stream: false } });
    await next.text();
    assert.deepEqual((calls[1].body.messages as unknown[])[0], { role: "assistant", content: "hello", reasoning_content: "plan" });
    assert.equal(calls[0].body.client_metadata, undefined);
  }, { choices: [{ message: { content: "hello", reasoning: "plan" }, finish_reason: "stop" }] });
});

for (const stream of [false, true]) test(`Codex Chat accepts a complete client envelope without forwarding client metadata (${stream})`, async () => {
  const metadata = { thread_id: "synthetic-thread", responses_lite: "true", future_client_field: { version: 2 } };
  const body = { model: "client-model", instructions: "be brief", input: [{ type: "additional_tools", role: "developer", tools: [{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec", format: { type: "text" } }] }] }, { role: "user", content: "hello" }], stream,
    client_metadata: metadata, prompt_cache_key: "synthetic-cache", store: false, include: ["reasoning.encrypted_content"], reasoning: { effort: "medium", summary: "auto" }, text: { verbosity: "low" } };
  const original = structuredClone(body);
  const reply = { choices: [{ message: { content: "hello", reasoning: "plan" }, finish_reason: "stop" }] };
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify(body) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    await response.text();
    assert.equal(calls[0].body.client_metadata, undefined);
    assert.equal(calls[0].body.prompt_cache_key, body.prompt_cache_key);
    assert.equal(calls[0].body.reasoning_effort, "medium");
    assert.equal(calls[0].body.verbosity, "low");
    assert.deepEqual(body, original);
  }, stream ? `data: ${JSON.stringify({ choices: [{ delta: reply.choices[0].message, finish_reason: "stop" }] })}\n\n` : reply);
});

for (const stream of [false, true]) test(`Codex Chat restores namespaced freeform tools and accepts their next turn (${stream})`, async () => {
  const call = { id: "call_exec", type: "function", function: { name: "functions__exec", arguments: JSON.stringify({ code: 'text("hello")' }) } };
  const tool = { type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec", format: { type: "text" } }] };
  await withRouter(async (routerBaseUrl, calls) => {
    const body = { stream, tools: [tool], input: "hello" };
    const response = await modelApiAdapter("chat").send({ client: "codex", model: "allowed", apiKey: "synthetic-key", routerBaseUrl, signal: new AbortController().signal, body });
    const raw = await response.text();
    const output = stream ? JSON.parse(raw.match(/event: response.completed\ndata: ([^\n]+)/)![1]).response.output : JSON.parse(raw).output;
    assert.equal(output[0].name, "exec"); assert.equal(output[0].namespace, "functions");
    assert.equal(output[0].type, "custom_tool_call"); assert.equal(output[0].input, 'text("hello")');
    const next = await modelApiAdapter("chat").send({ client: "codex", model: "allowed", apiKey: "synthetic-key", routerBaseUrl, signal: new AbortController().signal,
      body: { stream, tools: [tool], input: [output[0], { type: "custom_tool_call_output", call_id: "call_exec", output: "hello" }] } });
    await next.text();
    const messages = calls[1].body.messages as Array<{ tool_calls: Array<{ function: { name: string } }> }>;
    assert.equal(messages.find(message => message.tool_calls)?.tool_calls[0].function.name, "functions__exec");
  }, stream ? `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ ...call, index: 0 }] }, finish_reason: "tool_calls" }] })}\n\n` : { choices: [{ message: { content: null, tool_calls: [call] }, finish_reason: "tool_calls" }] });
});

for (const stream of [false, true]) test(`Codex Chat preserves plaintext reasoning in Responses output (${stream})`, async () => {
  const reply = stream ? [
    { choices: [{ delta: { reasoning: "plan " } }] },
    { choices: [{ delta: { reasoning: "briefly", content: "hello" }, finish_reason: "stop" }] },
  ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") : { choices: [{ message: { reasoning: "plan briefly", content: "hello" }, finish_reason: "stop" }] };
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify({ input: "hello", stream }) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    const raw = await response.text();
    const output = stream ? JSON.parse(raw.match(/event: response.completed\ndata: ([^\n]+)/)![1]).response.output : JSON.parse(raw).output;
    assert.deepEqual(output[0].summary, [{ type: "summary_text", text: "plan briefly" }]);
    assert.equal(output[1].content[0].text, "hello");
    const next = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify({ input: [...output, { role: "user", content: "next" }], stream }) }, routerBaseUrl);
    assert.equal(next.status, 200);
    await next.text();
    assert.deepEqual((calls[1].body.messages as unknown[])[0], { role: "assistant", content: "hello", reasoning_content: "plan briefly" });
  }, reply);
});

for (const stream of [false, true]) test(`Codex Responses restores a declared freeform executor from function payload (${stream})`, async () => {
  const code = 'text("hello")';
  const call = { type: "function_call", id: "f", call_id: "call_exec", name: "exec", namespace: "functions", arguments: JSON.stringify({ code }), status: "completed" };
  const output = { id: "r", status: "completed", output: [call] };
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.delta", item_id: "f", output_index: 0, delta: call.arguments.slice(0, 8) },
    { type: "response.function_call_arguments.delta", item_id: "f", output_index: 0, delta: call.arguments.slice(8) },
    { type: "response.function_call_arguments.done", item_id: "f", output_index: 0, arguments: call.arguments },
    { type: "response.output_item.done", output_index: 0, item: call },
    { type: "response.completed", response: output },
  ];
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("responses").send({ client: "codex", model: "allowed", apiKey: "synthetic-key", routerBaseUrl, signal: new AbortController().signal,
      body: { stream, input: "hello", tools: [{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec", format: { type: "text" } }] }] } });
    const expected = { type: "custom_tool_call", id: "f", call_id: "call_exec", name: "exec", namespace: "functions", input: code, status: "completed" };
    if (!stream) assert.deepEqual((await response.json() as { output: unknown[] }).output, [expected]);
    else {
      const text = await response.text();
      const received = text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
      assert.deepEqual(received.find(event => event.type === "response.output_item.done").item, expected);
      assert.deepEqual(received.find(event => event.type === "response.completed").response.output, [expected]);
      assert.equal(received.filter(event => event.type === "response.custom_tool_call_input.delta").map(event => event.delta).join(""), code);
      assert.equal(received.find(event => event.type === "response.custom_tool_call_input.done").input, code);
      assert.doesNotMatch(text, /response.function_call_arguments/);
      assert.deepEqual(received.map(event => event.sequence_number), received.map((_, index) => index));
    }
  }, stream ? events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("") : output);
});

test("Codex Chat preserves cache routing and request metadata accepted by Chat", async () => {
  const metadata = { prompt_cache_key: "synthetic-session", prompt_cache_retention: "in_memory", safety_identifier: "synthetic-user", service_tier: "auto" };
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key",
      body: JSON.stringify({ input: "hello", stream: false, include: ["reasoning.encrypted_content"], ...metadata }) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    for (const [key, value] of Object.entries(metadata)) assert.equal(calls[0].body[key], value);
  }, { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
});

for (const stream of [false, true]) test(`Codex Responses flattens executor namespace for Router and restores it for Codex (${stream})`, async () => {
  const tool = { type: "namespace", name: "functions", tools: [{ type: "function", name: "exec", parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } }] };
  const call = { type: "function_call", id: "f", call_id: "call_exec", name: "exec", namespace: "functions", arguments: JSON.stringify({ code: 'text("hello")' }), status: "completed" };
  const output = { id: "r", status: "completed", output: [call] };
  const { namespace: _namespace, ...flatCall } = { ...call, name: "functions__exec" };
  const upstream = { ...output, output: [flatCall] };
  await withRouter(async (routerBaseUrl, calls) => {
    const body = { stream, input: [{ type: "additional_tools", role: "developer", tools: [tool] }, { role: "user", content: "hello" }] };
    const response = await modelApiAdapter("responses").send({ client: "codex", model: "allowed", body, apiKey: "synthetic-key", routerBaseUrl, signal: new AbortController().signal });
    assert.deepEqual(calls[0].body.tools, [{ ...tool.tools[0], name: "functions__exec", description: "functions.exec" }]);
    if (stream) {
      const text = await response.text();
      const events = text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
      assert.deepEqual(events[0].item, call);
      assert.deepEqual(events[1].response, output);
    } else assert.deepEqual(await response.json(), output);
    const followup = { stream, tools: [tool], input: [call, { type: "function_call_output", call_id: call.call_id, output: "hello" }] };
    const next = await modelApiAdapter("responses").send({ client: "codex", model: "allowed", body: followup, apiKey: "synthetic-key", routerBaseUrl, signal: new AbortController().signal });
    await next.text();
    assert.deepEqual(calls[1].body.input, [flatCall, followup.input[1]]);
  }, stream ? `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: flatCall })}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: upstream })}\n\n` : upstream);
});

test("Codex Chat accepts the optional encrypted reasoning include selector", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key",
      body: JSON.stringify({ input: "hello", stream: false, include: ["reasoning.encrypted_content"] }) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(calls[0].body.messages, [{ role: "user", content: "hello" }]);
    assert.equal(calls[0].body.include, undefined);
  }, { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
});

for (const adapter of ["responses", "chat"] as const) test(`Codex ${adapter} promotes additional_tools without losing custom tools`, async () => {
  const tool = { type: "custom", name: "apply_patch", format: { type: "text" } };
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter, path: "/v1/responses", apiKey: "synthetic-key",
      body: JSON.stringify({ stream: false, input: [{ type: "additional_tools", role: "developer", tools: [tool] }, { role: "user", content: "hello" }] }) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    if (adapter === "responses") {
      const tools = calls[0].body.tools as Array<{ type: string; name: string; parameters: { properties: { input: { description: string } } } }>;
      assert.equal(tools[0].type, "function"); assert.equal(tools[0].name, tool.name);
      assert.match(tools[0].parameters.properties.input.description, /"type":"text"/);
      assert.deepEqual(calls[0].body.input, [{ role: "user", content: "hello" }]);
    } else {
      const tools = calls[0].body.tools as Array<{ function: { name: string } }>;
      assert.equal(tools[0].function.name, "apply_patch");
      const body = await response.json() as { output: Array<{ type: string; input: string }> };
      assert.equal(body.output[0].type, "custom_tool_call");
      assert.equal(body.output[0].input, "hello");
    }
  }, adapter === "responses" ? { id: "r", status: "completed", output: [] } : { choices: [{ message: { content: null, tool_calls: [{ id: "call_patch", type: "function", function: { name: "apply_patch", arguments: '{"input":"hello"}' } }] }, finish_reason: "tool_calls" }] });
});

// Codex Desktop 0.174 keeps a configuration_update item in history after the user picks a different model.
for (const adapter of ["responses", "chat"] as const) test(`Codex ${adapter} drops configuration_update and keeps the top-level effort`, async () => {
  const input = [
    { role: "user", content: "hello" },
    { type: "configuration_update", reasoning: { effort: "medium" } },
    { role: "user", content: "again" },
  ];
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter, path: "/v1/responses", apiKey: "synthetic-key",
      body: JSON.stringify({ stream: false, reasoning: { effort: "high" }, input }) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    if (adapter === "responses") {
      assert.deepEqual(calls[0].body.input, [{ role: "user", content: "hello" }, { role: "user", content: "again" }]);
      assert.deepEqual(calls[0].body.reasoning, { effort: "high" });
    } else {
      assert.deepEqual(calls[0].body.messages, [{ role: "user", content: "hello" }, { role: "user", content: "again" }]);
      assert.equal(calls[0].body.reasoning_effort, "high");
    }
  }, adapter === "responses" ? { id: "r", status: "completed", output: [] } : { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
});

// Codex replays each sub-agent reply as a private agent_message item; Router takes only standard messages.
const IMAGE = { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" };
const AGENT_MESSAGES = [
  { type: "agent_message", author: "/root/worker", recipient: "/root", content: [{ type: "input_text", text: "done" }] },
  { type: "agent_message", author: "/root/worker", recipient: "/root", content: "plain" },
  { type: "agent_message", author: "/root/worker", recipient: "/root", content: [] },
  { type: "agent_message", author: "/root/worker" },
  { type: "agent_message", author: "/root/worker", content: "   " },
  { type: "agent_message", author: "/root/worker", content: [{ type: "output_text", text: "" }] },
  { type: "agent_message", author: "/root/worker", content: [{ type: "input_text", text: " " }, IMAGE] },
  // A NEW_TASK from the parent puts the task text in a Codex-private encrypted_content part.
  { type: "agent_message", author: "/root", recipient: "/root/worker", content: [{ type: "input_text", text: "Task: " }, { type: "encrypted_content", encrypted_content: "fix it" }] },
  { type: "agent_message", author: "/root", content: [{ type: "encrypted_content" }] },
];
const NOTE = "(sub-agent message received)";

test("Codex Responses sends agent_message items to Router as user messages", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: "/v1/responses", apiKey: "synthetic-key",
      body: JSON.stringify({ stream: false, input: [{ role: "user", content: "hello" }, ...AGENT_MESSAGES] }) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    const user = (content: unknown[]) => ({ type: "message", role: "user", content });
    const note = user([{ type: "input_text", text: NOTE }]);
    assert.deepEqual(calls[0].body.input, [
      { role: "user", content: "hello" },
      user([{ type: "input_text", text: "done" }]),
      user([{ type: "input_text", text: "plain" }]),
      note, note, note, note,
      user([IMAGE]),
      user([{ type: "input_text", text: "Task: " }, { type: "input_text", text: "fix it" }]),
      note,
    ]);
  }, { id: "r", status: "completed", output: [] });
});

test("Codex Chat sends blank agent_message items as the sub-agent note", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key",
      body: JSON.stringify({ stream: false, input: AGENT_MESSAGES }) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(calls[0].body.messages, [
      { role: "user", content: "done" },
      { role: "user", content: "plain" },
      ...Array(4).fill({ role: "user", content: NOTE }),
      { role: "user", content: [{ type: "image_url", image_url: { url: IMAGE.image_url, detail: "auto" } }] },
      { role: "user", content: "Task: fix it" },
      { role: "user", content: NOTE },
    ]);
  }, { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
});

test("Codex Responses keeps a compacted or extended history usable with only standard items", async () => {
  const input = [
    { type: "compaction", encrypted_content: "gAAAA-synthetic-opaque" },
    { type: "context_compaction" },
    { type: "context_compaction", encrypted_content: "gAAAA-synthetic-opaque" },
    { role: "user", content: "hello" },
    { type: "reasoning", summary: [{ type: "summary_text", text: "plan" }] },
    { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "x" } },
    { type: "future_item_type", payload: { any: "thing" } },
    { type: "function_call", call_id: "call_1", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "call_1", output: "ok" },
  ];
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: "/v1/responses", apiKey: "synthetic-key",
      body: JSON.stringify({ stream: false, tools: [{ type: "function", name: "read", parameters: { type: "object" } }], input }) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    const compacted = { type: "message", role: "user", content: [{ type: "input_text", text: "[earlier conversation was compacted; the summary is stored in a format this model cannot read]" }] };
    assert.deepEqual(calls[0].body.input, [compacted, compacted, input[3], input[4], input[7], input[8]]);
    assert.doesNotMatch(JSON.stringify(calls[0].body.input), /gAAAA|future|web_search/);
  }, { id: "r", status: "completed", output: [] });
});

test("Codex Responses refuses history items that would leave an unpaired tool call", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    for (const item of [{ type: "local_shell_call", call_id: "call_1", action: { type: "exec", command: ["ls"] } }, { type: "tool_search_output", call_id: "call_1", tools: [] }]) {
      const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: "/v1/responses", apiKey: "synthetic-key",
        body: JSON.stringify({ stream: false, input: [item] }) }, routerBaseUrl);
      assert.equal(response.status, 400); assert.match(await response.text(), /無法轉換輸入類型/);
    }
    assert.equal(calls.length, 0);
  }, { id: "r", status: "completed", output: [] });
});

// Real requests captured from codex-cli (GitHub #23).
function codexSearchSample(name: string): { path: string; body: { commands: Record<string, unknown> } & Record<string, unknown> } {
  return fixture(`codex-search/${name}.json`);
}

async function withRouter(run: (url: string, calls: Array<{ path: string; body: Record<string, unknown>; headers: http.IncomingHttpHeaders }>) => Promise<void>, reply: unknown) {
  const calls: Array<{ path: string; body: Record<string, unknown>; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    calls.push({ path: req.url ?? "", body: JSON.parse(raw), headers: req.headers });
    if (req.url === "/v1/responses" && Array.isArray(calls.at(-1)!.body.input)) {
      const index = (calls.at(-1)!.body.input as Array<{ type?: string }>).findIndex(item => item.type === "custom_tool_call" || item.type === "custom_tool_call_output");
      if (index >= 0) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: `input[${index}]: unknown input item type: "custom_tool_call"` } })); return; }
    }
    if (req.url === "/v1/responses" && Array.isArray(calls.at(-1)!.body.input) && (calls.at(-1)!.body.input as Array<{ type?: string }>).some(item => item.type === "additional_tools")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: 'input[0]: unknown input item type: "additional_tools"' } }));
      return;
    }
    if (typeof reply === "string") {
      res.setHeader("content-type", "text/event-stream");
      const bytes = Buffer.from(reply); for (let i = 0; i < bytes.length; i += 7) res.write(bytes.subarray(i, i + 7));
      res.end();
    } else { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(reply)); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try { const address = server.address(); assert.ok(address && typeof address !== "string"); await run(`http://127.0.0.1:${address.port}`, calls); }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

test("Codex Responses merges inline tool groups with existing tools without mutating input", async () => {
  const tools = [{ type: "function", name: "read", parameters: { type: "object" } }];
  const extra = { type: "namespace", name: "files", tools: [{ type: "function", name: "write", parameters: { type: "object" } }] };
  const body = { tools, include: ["reasoning.encrypted_content"], input: [
    { type: "additional_tools", role: "developer", tools: [extra] },
    { role: "user", content: "hello" },
    { type: "additional_tools", role: "developer", tools: [] },
  ] };
  const original = structuredClone(body);
  await withRouter(async (routerBaseUrl, calls) => {
    await modelApiAdapter("responses").send({ client: "codex", model: "allowed", body, apiKey: "synthetic-key", routerBaseUrl, signal: new AbortController().signal });
    assert.deepEqual(calls[0].body.tools, [...tools, { ...extra.tools[0], name: "files__write", description: "files.write" }]);
    assert.deepEqual(calls[0].body.include, body.include);
    assert.deepEqual(calls[0].body.input, [{ role: "user", content: "hello" }]);
    assert.deepEqual(body, original);
  }, { status: "completed", output: [] });
});

test("Codex still refuses unsupported includes and malformed inline tool catalogs before sending", async () => {
  for (const adapter of ["chat", "responses"] as const) await withRouter(async (routerBaseUrl, calls) => {
    const bodies = [
      { input: [{ type: "additional_tools", role: "developer", tools: "invalid" }] },
      { input: [{ type: "additional_tools", role: "developer", tools: [], extra: "keep me" }] },
      ...(adapter === "chat" ? [{ input: "hello", include: ["message.output_text.logprobs"] }] : []),
    ];
    for (const body of bodies) {
      const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter, path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify(body) }, routerBaseUrl);
      assert.equal(response.status, 400);
    }
    assert.equal(calls.length, 0);
  }, {});
});

test("Claude Chat stream carries text and split tool arguments before normal completion", async () => {
  const chunks = [
    { choices: [{ delta: { content: "你好" } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_read", function: { name: "read", arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] }, finish_reason: "tool_calls" }] },
  ];
  await withRouter(async (routerBaseUrl) => {
    const response = await modelApiAdapter("chat").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: { stream: true, max_tokens: 100, messages: [{ role: "user", content: "hello" }] } });
    const sse = await response.text();
    assert.match(sse, /event: message_start/); assert.match(sse, /"text":"你好"/);
    assert.match(sse, /"id":"call_read"/); assert.match(sse, /"partial_json"/);
    assert.match(sse, /"stop_reason":"tool_use"/); assert.match(sse, /event: message_stop/);
  }, chunks.map(c => `data: ${JSON.stringify(c)}\r\n\r\n`).join("") + "data: [DONE]\r\n\r\n");
});

test("Claude Responses stream translates text and tool deltas into Messages", async () => {
  const events = [
    { type: "response.created", response: { id: "r", status: "in_progress" } },
    { type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: "你好" },
    { type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "f", call_id: "call_read", name: "read", arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: "f", delta: '{"path":"a"}' },
    { type: "response.completed", response: { id: "r", status: "completed", output: [
      { type: "message", id: "m", content: [{ type: "output_text", text: "你好" }] },
      { type: "function_call", id: "f", call_id: "call_read", name: "read", arguments: '{"path":"a"}' },
    ], usage: { input_tokens: 2, output_tokens: 4 } } },
  ];
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: { stream: true, messages: [{ role: "user", content: "hello" }], max_tokens: 100 } });
    const sse = await response.text(); assert.match(sse, /"text":"你好"/); assert.match(sse, /"id":"call_read"/);
    assert.equal((sse.match(/"text":"你好"/g) ?? []).length, 1);
    assert.match(sse, /"output_tokens":4/); assert.match(sse, /event: message_stop/);
  }, events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
});

test("Codex Chat stream retains custom apply_patch calls and checks upstream completion", async () => {
  const patch = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch";
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("chat").send({ client: "codex", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: { stream: true, input: "make a file", tools: [{ type: "custom", name: "apply_patch" }] } });
    const sse = await response.text(); assert.match(sse, /response.custom_tool_call_input.done/);
    const done = sse.match(/event: response.completed\ndata: ([^\n]+)/); assert.ok(done);
    assert.equal(JSON.parse(done[1]).response.output[0].input, patch);
  }, `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_patch", function: { name: "apply_patch", arguments: JSON.stringify({ input: patch }) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
});

for (const [id, client, reply] of [
  ["responses", "codex", 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n'],
  ["messages", "claude", 'event: message_stop\ndata: {"type":"message_stop"}\n\n'],
] as const) test(`${client} ${id} relays native SSE and refuses premature EOF`, async () => {
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter(id).send({ client, model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: { stream: true, input: "hello", messages: [{ role: "user", content: "hello" }] } });
    assert.equal(await response.text(), reply);
  }, reply);
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter(id).send({ client, model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: { stream: true } });
    await assert.rejects(response.text(), /中斷/);
  }, 'data: {"type":"ping"}\n\n');
});

test("unrepresentable data fails before contacting Router and never changes adapters", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    for (const [client, body] of [
      ["codex", { input: [{ type: "local_shell_call", call_id: "call_1", action: { type: "exec", command: ["ls"] } }] }],
      ["codex", { input: [{ type: "tool_search_output", role: "assistant", content: "x", call_id: "call_1", tools: [] }] }],
      ["codex", { input: [{ type: "message", role: "user", content: [{ type: "input_file", file_id: "file_1" }] }] }],
      ["codex", { input: "hello", tools: [{ type: "web_search" }] }],
      ["codex", { input: [{ type: "function_call", call_id: "call_1", name: "read", arguments: "{}", namespace: "files" }] }],
      ["codex", { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello", annotations: [{ type: "url_citation" }] }] }] }],
      ["claude", { messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "secret", signature: "signed" }] }], max_tokens: 100 }],
    ] as const) {
      const response = await sendRouter({ client, target: "router", model: "allowed", adapter: "chat", path: client === "codex" ? "/v1/responses" : "/v1/messages", body: JSON.stringify(body), apiKey: "synthetic-key" }, routerBaseUrl);
      assert.equal(response.status, 400); assert.match(await response.text(), /無法/);
    }
    assert.equal(calls.length, 0);
  }, {});
});

test("grammar-defined apply_patch retains its definition and freeform result through Chat", async () => {
  const definition = 'start: "*** Begin Patch" /[\\s\\S]*/ "*** End Patch"';
  const patch = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch";
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("chat").send({ client: "codex", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: { input: "make file", stream: false, tools: [{ type: "custom", name: "apply_patch", format: { type: "grammar", syntax: "lark", definition } }] } });
    const tools = calls[0].body.tools as Array<{ function: { parameters: { properties: { input: { description: string } } } } }>;
    const description = tools[0].function.parameters.properties.input.description;
    assert.deepEqual(JSON.parse(description.slice(description.indexOf("{"))), { type: "grammar", syntax: "lark", definition });
    const body = await response.json() as { output: Array<{ type: string; input: string }> };
    assert.equal(body.output[0].type, "custom_tool_call"); assert.equal(body.output[0].input, patch);
  }, { choices: [{ message: { content: null, tool_calls: [{ id: "call_patch", type: "function", function: { name: "apply_patch", arguments: JSON.stringify({ input: patch }) } }] }, finish_reason: "tool_calls" }] });
});

for (const client of ["codex", "claude"] as const) test(`${client} Chat waits for a complete tool name and rejects missing tool identity`, async () => {
  const requestBody = client === "codex" ? { input: "hello", stream: true } : { messages: [{ role: "user", content: "hello" }], max_tokens: 100, stream: true };
  const first = { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "rea", arguments: '{"path":' } }] } }] };
  const last = { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "d", arguments: '"a"}' } }] }, finish_reason: "tool_calls" }] };
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("chat").send({ client, model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: requestBody });
    const sse = await response.text(); assert.match(sse, /"name":"read"/); assert.doesNotMatch(sse, /"name":"rea"/);
  }, [first, last].map(value => `data: ${JSON.stringify(value)}\n\n`).join(""));
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("chat").send({ client, model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: requestBody });
    await assert.rejects(response.text(), /名稱|識別/);
  }, `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { arguments: "{}" } }] }, finish_reason: "tool_calls" }] })}\n\n`);
});

for (const client of ["codex", "claude"] as const) test(`${client} Chat JSON refuses empty or unidentifiable tool turns and labels upstream shape failures`, async () => {
  for (const reply of [
    { choices: [{ message: { content: null }, finish_reason: "tool_calls" }] },
    { choices: [{ message: { content: null, tool_calls: [{ id: "", function: { name: "", arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
    { choices: "invalid" },
  ]) await withRouter(async routerBaseUrl => {
    const response = await sendRouter({ client, target: "router", model: "allowed", adapter: "chat", path: client === "codex" ? "/v1/responses" : "/v1/messages", apiKey: "synthetic-key", body: JSON.stringify(client === "codex" ? { input: "hello", stream: false } : { messages: [{ role: "user", content: "hello" }], max_tokens: 100, stream: false }) }, routerBaseUrl);
    assert.equal(response.status, 502);
  }, reply);
});

test("Claude Responses refuses to mislabel content-filter incomplete results as token limits", async () => {
  await withRouter(async routerBaseUrl => {
    const response = await sendRouter({ client: "claude", target: "router", model: "allowed", adapter: "responses", path: "/v1/messages", apiKey: "synthetic-key", body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], max_tokens: 100 }) }, routerBaseUrl);
    assert.equal(response.status, 502); assert.match(await response.text(), /content_filter/);
  }, { id: "r", status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] });
});

test("Chat streams with missing completion or malformed tool arguments cannot finish successfully", async () => {
  for (const client of ["codex", "claude"] as const) for (const delta of [
    { choices: [{ delta: { content: "partial" } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: "{" } }] }, finish_reason: "tool_calls" }] },
  ]) await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("chat").send({ client, model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: client === "codex" ? { input: "hello", stream: true } : { messages: [{ role: "user", content: "hello" }], max_tokens: 100, stream: true } });
    await assert.rejects(response.text(), /中斷|參數/);
  }, `data: ${JSON.stringify(delta)}\n\n`);
});

test("Codex Chat reports token-limit truncation as incomplete and preserves token usage", async () => {
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("chat").send({ client: "codex", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: { stream: false, input: "hello", max_output_tokens: 1 } });
    const body = await response.json() as { status: string; incomplete_details: unknown; usage: unknown };
    assert.equal(body.status, "incomplete"); assert.deepEqual(body.incomplete_details, { reason: "max_output_tokens" });
    assert.deepEqual(body.usage, { input_tokens: 2, output_tokens: 1, total_tokens: 3 });
  }, { choices: [{ message: { content: "partial" }, finish_reason: "length" }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } });
});

test("aborting a downstream request cancels the ongoing upstream stream", async () => {
  let disconnected!: () => void;
  const gone = new Promise<void>(resolve => { disconnected = resolve; });
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume body */ }
    res.setHeader("content-type", "text/event-stream"); res.write('data: {"type":"response.created"}\n\n');
    res.on("close", disconnected);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const controller = new AbortController();
    const response = await modelApiAdapter("responses").send({ client: "codex", model: "allowed", routerBaseUrl: `http://127.0.0.1:${address.port}`, apiKey: "synthetic-key", signal: controller.signal, body: { input: "hello", stream: true } });
    const reader = response.body!.getReader(); await reader.read(); controller.abort();
    await assert.rejects(reader.read());
    await Promise.race([gone, new Promise<never>((_, reject) => { const timeout = setTimeout(() => reject(new Error("upstream did not close")), 2000); timeout.unref(); })]);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("cancelling a response body releases a stalled upstream without changing the caller signal", async () => {
  let closed!: () => void;
  const gone = new Promise<void>(resolve => { closed = resolve; });
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume body */ }
    res.setHeader("content-type", "text/event-stream"); res.flushHeaders(); res.on("close", closed);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const caller = new AbortController();
    const response = await modelApiAdapter("responses").send({ client: "codex", model: "allowed", routerBaseUrl: `http://127.0.0.1:${address.port}`, apiKey: "synthetic-key", signal: caller.signal, body: { input: "hello", stream: true } });
    await Promise.race([response.body!.cancel().then(() => gone), new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("upstream cancellation stalled")), 500); timer.unref(); })]);
    assert.equal(caller.signal.aborted, false);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("Claude uses Responses for an image and a tool round-trip and receives Messages JSON", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: { stream: false, max_tokens: 100, system: "Help", tools: [{ name: "read", input_schema: { type: "object" } }], messages: [
        { role: "user", content: [{ type: "text", text: "看圖" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } }] },
        { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "read", input: { path: "a" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "file content" }] },
      ] },
    });
    assert.equal(calls[0].path, "/v1/responses");
    assert.deepEqual(calls[0].body.input, [
      { role: "user", content: [{ type: "input_text", text: "看圖" }, { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" }] },
      { type: "function_call", call_id: "call_1", name: "read", arguments: '{"path":"a"}' },
      { type: "function_call_output", call_id: "call_1", output: "file content" },
    ]);
    assert.deepEqual(calls[0].body.tools, [{ type: "function", name: "read", strict: false, parameters: { type: "object" } }]);
    assert.deepEqual(await response.json(), { id: "resp_tool", type: "message", role: "assistant", model: "allowed", content: [
      { type: "text", text: "下一步" }, { type: "tool_use", id: "call_2", name: "read", input: { path: "b" } },
    ], stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 5, output_tokens: 8 } });
  }, { id: "resp_tool", status: "completed", output: [
    { type: "message", content: [{ type: "output_text", text: "下一步", annotations: [] }] },
    { type: "function_call", call_id: "call_2", name: "read", arguments: '{"path":"b"}' },
  ], usage: { input_tokens: 5, output_tokens: 8 } });
});

test("Claude uses Chat for multiple turns and receives its tool call in Messages format", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("chat").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: { stream: false, max_tokens: 100, messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "done" }, { type: "text", text: "next" }] },
      ] },
    });
    assert.equal(calls[0].path, "/v1/chat/completions");
    assert.deepEqual(calls[0].body.messages, [
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "done" }, { role: "user", content: "next" },
    ]);
    const body = await response.json() as { content: unknown; stop_reason: string };
    assert.deepEqual(body.content, [{ type: "tool_use", id: "call_2", name: "read", input: { path: "b" } }]);
    assert.equal(body.stop_reason, "tool_use");
  }, { id: "chat_tool", choices: [{ message: { content: null, tool_calls: [{ id: "call_2", type: "function", function: { name: "read", arguments: '{"path":"b"}' } }] }, finish_reason: "tool_calls" }] });
});

// Shape of a real Claude Code 2.1.296 main-conversation request (second turn after two tool calls).
const claudeCodeUserId = JSON.stringify({ device_id: "0".repeat(64), account_uuid: "", session_id: "s" });
const claudeCodeUser = createHash("sha256").update(claudeCodeUserId).digest("hex");
const claudeCodeTurn = (stream: boolean) => ({
  stream, max_tokens: 32000, thinking: { type: "adaptive", display: "omitted" }, output_config: { effort: "high" },
  context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
  metadata: { user_id: claudeCodeUserId },
  system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.296; cch=abc;" },{ type: "text", text: "You are Claude Code.", cache_control: { type: "ephemeral" } }],
  tools: [{ name: "Bash", description: "Run", input_schema: { type: "object" } }],
  messages: [
    { role: "user", content: [{ type: "text", text: "run it" }] },
    { role: "system", content: "# Environment" },
    { role: "assistant", content: [{ type: "text", text: "running" },
      { type: "tool_use", id: "toolu_01", name: "Bash", input: { command: "exit 3" } },
      { type: "tool_use", id: "toolu_02", name: "Bash", input: { command: "echo hi" }, cache_control: { type: "ephemeral" } }] },
    { role: "user", content: [{ type: "tool_result", content: "Exit code 3", is_error: true, tool_use_id: "toolu_01" },
      { tool_use_id: "toolu_02", type: "tool_result", content: "hi", is_error: false, cache_control: { type: "ephemeral" } }] },
  ],
});

test("a real Claude Code turn reaches Responses and textless upstream reasoning is left out of the reply", async () => {
  const output = [
    { type: "reasoning", id: "rs_1", summary: [] },
    { type: "message", id: "m", content: [{ type: "output_text", text: "完成" }] },
  ];
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: claudeCodeTurn(false) });
    assert.deepEqual(calls[0].body, {
      model: "allowed", store: false, stream: false, max_output_tokens: 32000, user: claudeCodeUser, reasoning: { effort: "high" }, include: ["reasoning.encrypted_content"], instructions: "You are Claude Code.",
      tools: [{ type: "function", name: "Bash", description: "Run", strict: false, parameters: { type: "object" } }],
      input: [
        { role: "user", content: [{ type: "input_text", text: "run it" }] },
        { role: "developer", content: [{ type: "input_text", text: "# Environment" }] },
        { role: "assistant", content: [{ type: "output_text", text: "running" }] },
        { type: "function_call", call_id: "toolu_01", name: "Bash", arguments: '{"command":"exit 3"}' },
        { type: "function_call", call_id: "toolu_02", name: "Bash", arguments: '{"command":"echo hi"}' },
        { type: "function_call_output", call_id: "toolu_01", output: "[tool error] Exit code 3" },
        { type: "function_call_output", call_id: "toolu_02", output: "hi" },
      ],
    });
    assert.deepEqual((await response.json() as { content: unknown }).content, [{ type: "text", text: "完成" }]);
  }, { id: "r", status: "completed", output });
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
    { type: "response.reasoning_summary_text.delta", item_id: "rs_1", delta: "想" },
    { type: "response.output_text.delta", item_id: "m", output_index: 1, content_index: 0, delta: "完成" },
    { type: "response.completed", response: { id: "r", status: "completed", output } },
  ];
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: claudeCodeTurn(true) });
    const sse = await response.text();
    assert.match(sse, /"text":"完成"/); assert.doesNotMatch(sse, /想/); assert.match(sse, /event: message_stop/);
  }, events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
});

test("a real Claude Code turn reaches Chat", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("chat").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: claudeCodeTurn(false) });
    assert.deepEqual(calls[0].body.messages, [
      { role: "system", content: "You are Claude Code." },
      { role: "user", content: "run it" },
      { role: "system", content: "# Environment" },
      { role: "assistant", content: "running", tool_calls: [
        { id: "toolu_01", type: "function", function: { name: "Bash", arguments: '{"command":"exit 3"}' } },
        { id: "toolu_02", type: "function", function: { name: "Bash", arguments: '{"command":"echo hi"}' } }] },
      { role: "tool", tool_call_id: "toolu_01", content: "[tool error] Exit code 3" },
      { role: "tool", tool_call_id: "toolu_02", content: "hi" },
    ]);
    assert.equal(calls[0].body.reasoning_effort, "high"); assert.equal(calls[0].body.user, claudeCodeUser);
    for (const key of ["thinking", "context_management"]) assert.equal(key in calls[0].body, false);
    assert.deepEqual((await response.json() as { content: unknown }).content, [{ type: "text", text: "完成" }]);
  }, { id: "c", choices: [{ message: { content: "完成" }, finish_reason: "stop" }] });
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("chat").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: claudeCodeTurn(true) });
    const sse = await response.text();
    assert.match(sse, /"text":"完成"/); assert.match(sse, /event: message_stop/);
  }, [{ choices: [{ delta: { content: "完成" }, finish_reason: "stop" }] }].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
});

test("Claude fields and content types the adapters do not know are left out without blocking the request", async () => {
  const body = {
    stream: false, max_tokens: 100, future_option: { on: true }, thinking: { type: "adaptive", future: 1 }, metadata: { user_id: "u", future: 1 },
    system: [{ type: "text", text: "Help", citations: [] }, { type: "future_block" }],
    tools: [{ name: "read", input_schema: { type: "object" }, defer_loading: true }], tool_choice: { type: "auto", future: 1 },
    messages: [
      { role: "user", future: 1, content: [{ type: "text", text: "hi", citations: [] }, { type: "future_block", data: "x" }] },
      { role: "assistant", content: [{ type: "future_block" }, { type: "tool_use", id: "call_1", name: "read", input: {}, caller: { type: "direct" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", future: 1, content: [{ type: "text", text: "done" }, { type: "future_block" }] }] },
    ],
  };
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body });
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0].body, {
      model: "allowed", store: false, stream: false, max_output_tokens: 100, user: "u", include: ["reasoning.encrypted_content"], reasoning: { summary: "auto" }, instructions: "Help", tool_choice: "auto",
      tools: [{ type: "function", name: "read", strict: false, parameters: { type: "object" } }],
      input: [
        { role: "user", content: [{ type: "input_text", text: "hi" }] },
        { type: "function_call", call_id: "call_1", name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: [{ type: "input_text", text: "done" }] },
      ],
    });
  }, { id: "r", status: "completed", output: [] });
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("chat").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body });
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0].body.messages, [
      { role: "system", content: "Help" }, { role: "user", content: "hi" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", content: [{ type: "text", text: "done" }] },
    ]);
    assert.equal("future_option" in calls[0].body, false);
  }, { id: "c", choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
});

type ClaudeBlock = { type: string; thinking?: string; signature?: string; text?: string };
const sseBlocks = (sse: string): ClaudeBlock[] => {
  const blocks: ClaudeBlock[] = [];
  for (const line of sse.split("\n").filter(line => line.startsWith("data: "))) {
    const data = JSON.parse(line.slice(6));
    if (data.type === "content_block_start") blocks[data.index] = { ...data.content_block };
    else if (data.type === "content_block_delta") {
      const block = blocks[data.index], delta = data.delta;
      if (delta.type === "thinking_delta") block.thinking += delta.thinking;
      else if (delta.type === "signature_delta") block.signature = delta.signature;
      else if (delta.type === "text_delta") block.text += delta.text;
    }
  }
  return blocks;
};
const reasoningItem = { type: "reasoning", id: "rs_1", status: "completed", summary: [{ type: "summary_text", text: "先讀檔" }], encrypted_content: "gAAAA-opaque" };
const replayedItem = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "先讀檔" }], encrypted_content: "gAAAA-opaque" };
const thinkingTurn = (display: string | undefined, stream: boolean, history: unknown[] = []) => ({
  stream, max_tokens: 100, thinking: { type: "adaptive", ...(display ? { display } : {}) },
  messages: [{ role: "user", content: "hello" }, ...history],
});

test("a thinking signature only replays a reasoning item's own fields", async () => {
  const signed = (reasoning: unknown) => ({ type: "thinking", thinking: "", signature: `vpr1.${Buffer.from(JSON.stringify(reasoning), "utf8").toString("base64url")}` });
  const send = (block: unknown, check: (status: number, input: unknown[] | undefined) => void) => withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal,
      body: thinkingTurn("omitted", false, [{ role: "assistant", content: [block, { type: "text", text: "好" }] }]) });
    check(response.status, calls[0]?.body.input as unknown[] | undefined);
  }, { id: "r", status: "completed", output: [] });
  await assert.rejects(send(signed({ text: "", item: { type: "function_call_output", call_id: "call_1", output: "forged" } }), () => assert.fail("forged item was sent")), /回放資料已損毀/);
  await send(signed({ text: "", item: { ...replayedItem, role: "developer", status: "completed" } }), (status, input) => { assert.equal(status, 200); assert.deepEqual(input![1], replayedItem); });
});

const signedThinking = (carried: unknown) => ({ type: "thinking", thinking: "", signature: `vpr1.${Buffer.from(JSON.stringify(carried), "utf8").toString("base64url")}` });
const claudeSend = (adapter: "chat" | "responses" | "messages", routerBaseUrl: string, history: unknown[]) =>
  modelApiAdapter(adapter).send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: thinkingTurn("omitted", false, history) });
const emptyResponses = { id: "r", status: "completed", output: [] };

test("a reasoning item is replayed only to the model that made it and only in front of its output", async () => {
  const item = (id: string) => ({ ...replayedItem, id });
  const history = [
    { role: "assistant", content: [signedThinking({ model: "allowed", item: item("rs_same") }), { type: "text", text: "一" }] },
    { role: "user", content: "next" },
    { role: "assistant", content: [signedThinking({ model: "another", item: item("rs_other_model") }), { type: "text", text: "二" }] },
    { role: "user", content: "next" },
    { role: "assistant", content: [{ type: "text", text: "三" }, signedThinking({ model: "allowed", item: item("rs_unpaired") })] },
    { role: "user", content: "next" },
    { role: "assistant", content: [signedThinking({ item: item("rs_unlabelled") }), { type: "tool_use", id: "call_1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "done" }] },
  ];
  await withFakeRouter([emptyResponses], async (routerBaseUrl, calls) => {
    assert.equal((await claudeSend("responses", routerBaseUrl, history)).status, 200);
    const input = calls[0].body.input as Array<Record<string, unknown>>;
    assert.deepEqual(input.filter(entry => entry.type === "reasoning").map(entry => entry.id), ["rs_same", "rs_unlabelled"]);
    assert.equal(input[input.findIndex(entry => entry.id === "rs_same") + 1].role, "assistant");
    assert.equal(input[input.findIndex(entry => entry.id === "rs_unlabelled") + 1].type, "function_call");
  });
});

test("a thinking signature names its model and stores reasoning text once", async () => {
  await withFakeRouter([{ id: "r", status: "completed", output: [reasoningItem, { type: "message", id: "m", content: [{ type: "output_text", text: "好" }] }] }], async routerBaseUrl => {
    const { content } = await (await claudeSend("responses", routerBaseUrl, [])).json() as { content: ClaudeBlock[] };
    assert.deepEqual(JSON.parse(Buffer.from(content[0].signature!.slice("vpr1.".length), "base64url").toString("utf8")), { model: "allowed", item: replayedItem });
  });
});

for (const status of [400, 422]) test(`a Responses request the upstream rejects with ${status} is sent once more without replayed reasoning`, async () => {
  const history = [{ role: "assistant", content: [signedThinking({ model: "allowed", item: replayedItem }), { type: "text", text: "好" }] }, { role: "user", content: "next" }];
  await withFakeRouter([new Failure(status, { error: { message: "encrypted content could not be verified" } }), emptyResponses], async (routerBaseUrl, calls) => {
    assert.equal((await claudeSend("responses", routerBaseUrl, history)).status, 200);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].body.include, ["reasoning.encrypted_content"]);
    assert.equal(calls[1].body.include, undefined);
    assert.deepEqual((calls[1].body.input as Array<Record<string, unknown>>).map(entry => entry.type ?? entry.role), ["user", "assistant", "user"]);
  });
});

test("the first rejection is returned when the request without replayed reasoning also fails, and other failures are not retried", async () => {
  await withFakeRouter([new Failure(400, { error: { message: "first" } }), new Failure(400, { error: { message: "second" } })], async (routerBaseUrl, calls) => {
    const response = await claudeSend("responses", routerBaseUrl, []);
    assert.equal(response.status, 400); assert.match(await response.text(), /first/); assert.equal(calls.length, 2);
  });
  await withFakeRouter([new Failure(429, { error: { message: "slow down" } })], async (routerBaseUrl, calls) => {
    assert.equal((await claudeSend("responses", routerBaseUrl, [])).status, 429); assert.equal(calls.length, 1);
  });
});

test("a Chat request the upstream rejects is sent once more without reasoning_content", async () => {
  const history = [{ role: "assistant", content: [signedThinking({ model: "allowed", text: "先想" }), { type: "text", text: "好" }] }, { role: "user", content: "next" }];
  const answer = { id: "c", choices: [{ message: { content: "ok" }, finish_reason: "stop" }] };
  await withFakeRouter([new Failure(400, { error: { message: "reasoning_content is not allowed" } }), answer], async (routerBaseUrl, calls) => {
    assert.equal((await claudeSend("chat", routerBaseUrl, history)).status, 200);
    assert.equal((calls[0].body.messages as Array<Record<string, unknown>>)[1].reasoning_content, "先想");
    assert.deepEqual((calls[1].body.messages as unknown[])[1], { role: "assistant", content: "好" });
  });
  // Nothing to take out, so the rejection stands.
  await withFakeRouter([new Failure(400, { error: { message: "bad" } })], async (routerBaseUrl, calls) => {
    assert.equal((await claudeSend("chat", routerBaseUrl, [])).status, 400); assert.equal(calls.length, 1);
  });
});

test("the Messages adapter does not send thinking blocks made for another adapter", async () => {
  const anthropic = { type: "thinking", thinking: "real", signature: "anthropic-signature" };
  const history = [
    { role: "assistant", content: [signedThinking({ model: "allowed", item: replayedItem }), anthropic, { type: "text", text: "好" }] },
    { role: "user", content: "next" },
  ];
  await withFakeRouter([{ id: "msg", type: "message", role: "assistant", content: [] }], async (routerBaseUrl, calls) => {
    assert.equal((await claudeSend("messages", routerBaseUrl, history)).status, 200);
    assert.deepEqual((calls[0].body.messages as Array<Record<string, unknown>>)[1].content, [anthropic, { type: "text", text: "好" }]);
  });
});

test("reasoning items without an id each become their own thinking block in a stream", async () => {
  const first = { type: "reasoning", summary: [], encrypted_content: "one" }, second = { type: "reasoning", summary: [], encrypted_content: "two" };
  const output = [first, second, { type: "message", id: "m", content: [{ type: "output_text", text: "好" }] }];
  const events = [
    { type: "response.output_item.done", output_index: 0, item: first }, { type: "response.output_item.done", output_index: 1, item: second },
    { type: "response.output_text.delta", item_id: "m", output_index: 2, content_index: 0, delta: "好" },
    { type: "response.completed", response: { id: "r", status: "completed", output } },
  ];
  await withFakeRouter([events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")], async routerBaseUrl => {
    const response = await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: thinkingTurn("omitted", true) });
    assert.equal((await response.text()).match(/"type":"signature_delta"/g)?.length, 2);
  });
});

test("Responses reasoning reaches Claude Code as a thinking block and returns to the upstream unchanged", async () => {
  const output = [reasoningItem, { type: "message", id: "m", content: [{ type: "output_text", text: "好" }] }, { type: "function_call", id: "f", call_id: "call_1", name: "read", arguments: "{}" }];
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
    { type: "response.reasoning_summary_text.delta", item_id: "rs_1", delta: "先讀檔" },
    { type: "response.output_item.done", output_index: 0, item: reasoningItem },
    { type: "response.output_text.delta", item_id: "m", output_index: 1, content_index: 0, delta: "好" },
    { type: "response.completed", response: { id: "r", status: "completed", output } },
  ];
  for (const [display, shown] of [[undefined, "先讀檔"], ["omitted", ""]] as const) {
    const replies: ClaudeBlock[][] = [];
    await withRouter(async (routerBaseUrl, calls) => {
      const response = await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: thinkingTurn(display, false) });
      assert.deepEqual(calls[0].body.include, ["reasoning.encrypted_content"]);
      assert.deepEqual(calls[0].body.reasoning, display ? undefined : { summary: "auto" });
      replies.push((await response.json() as { content: ClaudeBlock[] }).content);
    }, { id: "r", status: "completed", output });
    await withRouter(async routerBaseUrl => {
      const response = await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: thinkingTurn(display, true) });
      replies.push(sseBlocks(await response.text()));
    }, events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
    for (const content of replies) {
      assert.deepEqual(content.map(block => block.type), ["thinking", "text", "tool_use"]);
      assert.equal(content[0].thinking, shown); assert.match(content[0].signature!, /^vpr1\./);
      const history = [{ role: "assistant", content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "done" }] }];
      await withRouter(async (routerBaseUrl, calls) => {
        await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: thinkingTurn(display, false, history) });
        assert.deepEqual((calls[0].body.input as unknown[]).slice(1), [
          replayedItem, { role: "assistant", content: [{ type: "output_text", text: "好" }] },
          { type: "function_call", call_id: "call_1", name: "read", arguments: "{}" }, { type: "function_call_output", call_id: "call_1", output: "done" },
        ]);
      }, { id: "r", status: "completed", output: [] });
      // The same history sent through Chat keeps the reasoning text on the assistant message.
      await withRouter(async (routerBaseUrl, calls) => {
        await modelApiAdapter("chat").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: thinkingTurn(display, false, history) });
        assert.deepEqual((calls[0].body.messages as unknown[])[1], { role: "assistant", content: "好", reasoning_content: "先讀檔", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] });
      }, { id: "c", choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    }
  }
});

test("Chat reasoning reaches Claude Code as a thinking block and returns as reasoning_content", async () => {
  const replies: ClaudeBlock[][] = [];
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("chat").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: thinkingTurn(undefined, false) });
    replies.push((await response.json() as { content: ClaudeBlock[] }).content);
  }, { id: "c", choices: [{ message: { content: "好", reasoning_content: "先讀檔" }, finish_reason: "stop" }] });
  await withRouter(async routerBaseUrl => {
    const response = await modelApiAdapter("chat").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: thinkingTurn(undefined, true) });
    replies.push(sseBlocks(await response.text()));
  }, [{ choices: [{ delta: { reasoning_content: "先" } }] }, { choices: [{ delta: { reasoning_content: "讀檔" } }] }, { choices: [{ delta: { content: "好" }, finish_reason: "stop" }] }].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
  for (const content of replies) {
    assert.deepEqual(content.map(block => [block.type, block.thinking ?? block.text]), [["thinking", "先讀檔"], ["text", "好"]]);
    const history = [{ role: "assistant", content }, { role: "user", content: "next" }];
    await withRouter(async (routerBaseUrl, calls) => {
      await modelApiAdapter("chat").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: thinkingTurn(undefined, false, history) });
      assert.deepEqual((calls[0].body.messages as unknown[])[1], { role: "assistant", content: "好", reasoning_content: "先讀檔" });
    }, { id: "c", choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    // Chat reasoning has no Responses item, so a later Responses turn leaves it out.
    await withRouter(async (routerBaseUrl, calls) => {
      await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: thinkingTurn(undefined, false, history) });
      assert.deepEqual((calls[0].body.input as unknown[])[1], { role: "assistant", content: [{ type: "output_text", text: "好" }] });
    }, { id: "r", status: "completed", output: [] });
  }
});

test("a client that did not ask for thinking gets no thinking block", async () => {
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("responses").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body: { stream: false, max_tokens: 100, messages: [{ role: "user", content: "hello" }] } });
    assert.equal("include" in calls[0].body, false);
    assert.deepEqual((await response.json() as { content: unknown }).content, [{ type: "text", text: "好" }]);
  }, { id: "r", status: "completed", output: [reasoningItem, { type: "message", id: "m", content: [{ type: "output_text", text: "好" }] }] });
});

test("Messages adapter preserves Claude thinking, images, and protocol headers", async () => {
  const body = { messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }] }], thinking: { type: "enabled", budget_tokens: 1024 }, max_tokens: 2048, stream: false };
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter("messages").send({ client: "claude", model: "allowed", routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal, body,
      headers: { "anthropic-version": "2023-06-01", "anthropic-beta": "test-beta", authorization: "Bearer client-secret" } });
    assert.equal(calls[0].path, "/v1/messages");
    assert.deepEqual(calls[0].body, { ...body, model: "allowed" });
    assert.equal(calls[0].headers["anthropic-beta"], "test-beta");
    assert.equal(calls[0].headers.authorization, "Bearer synthetic-key");
    assert.deepEqual(await response.json(), { type: "message", content: [{ type: "text", text: "ok" }] });
  }, { type: "message", content: [{ type: "text", text: "ok" }] });
});

test("Responses adapter preserves Codex payload and rewrites the allowed model", async () => {
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    assert.equal(req.url, "/v1/responses");
    assert.equal(req.headers.authorization, "Bearer synthetic-key");
    assert.deepEqual(JSON.parse(raw), { model: "allowed", input: "你好", stream: false, reasoning: { effort: "low" } });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "resp_test", status: "completed", output: [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await modelApiAdapter("responses").send({
      client: "codex", model: "allowed", body: { model: "original", input: "你好", stream: false, reasoning: { effort: "low" } },
      routerBaseUrl: `http://127.0.0.1:${address.port}`, apiKey: "synthetic-key", signal: new AbortController().signal,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { id: "resp_test", status: "completed", output: [] });
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("Chat adapter carries Codex text and images and returns a non-streaming Responses result", async () => {
  const server = http.createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    assert.equal(req.url, "/v1/chat/completions");
    assert.deepEqual(JSON.parse(raw).messages, [{ role: "user", content: [
      { type: "text", text: "看圖" }, { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=", detail: "auto" } },
    ] }]);
    assert.equal(JSON.parse(raw).stream, false);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: "圖中有文字" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const response = await modelApiAdapter("chat").send({ client: "codex", model: "allowed", apiKey: "synthetic-key",
      routerBaseUrl: `http://127.0.0.1:${address.port}`, signal: new AbortController().signal,
      body: { input: [{ role: "user", content: [{ type: "input_text", text: "看圖" }, { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" }] }], stream: false },
    });
    const body = await response.json() as { output: Array<{ content: Array<{ text: string }> }> };
    assert.equal(body.output[0].content[0].text, "圖中有文字");
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

for (const adapter of ["chat", "responses"] as const) test(`Codex ${adapter} sends code-mode guidance with its actual tool identity`, async () => {
  const body = { instructions: "ORIGINAL RULES", stream: false, input: [{ type: "additional_tools", role: "developer", tools: [{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec", format: { type: "text" } }] }] }, { role: "user", content: "hello" }] };
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await modelApiAdapter(adapter).send({ client: "codex", model: "allowed", body, routerBaseUrl, apiKey: "synthetic-key", signal: new AbortController().signal });
    await response.text();
    const sent = calls[0].body;
    const guidance = adapter === "chat" ? JSON.stringify(sent.messages) : String(sent.instructions);
    assert.match(guidance, /ORIGINAL RULES/);
    assert.match(guidance, /Nothing in the isolate is echoed automatically/);
    assert.match(guidance, /Host contract for the nested helpers/);
    assert.match(guidance, /ALL_TOOLS/);
    assert.match(JSON.stringify(sent.tools), /JavaScript source for unified exec/);
    if (adapter === "chat") assert.match(guidance, /functions__exec/);
    assert.deepEqual(body.instructions, "ORIGINAL RULES");
  }, adapter === "chat" ? { choices: [{ message: { content: "hello" }, finish_reason: "stop" }] } : { object: "response", status: "completed", output: [] });
});

for (const stream of [false, true]) test(`Chat accepts Codex private message metadata without forwarding it (${stream})`, async () => {
  const body = { stream, input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }], internal_chat_message_metadata_passthrough: { turn_id: "synthetic" } },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }], internal_chat_message_metadata_passthrough: { turn_id: "synthetic" } },
    { type: "message", role: "user", content: [{ type: "input_text", text: "again" }], future_message_extension: undefined },
  ] };
  const original = structuredClone(body);
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify(body) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    const reply = await response.text();
    assert.ok(stream ? reply.includes("event: response.completed") : JSON.parse(reply).status === "completed");
    assert.doesNotMatch(JSON.stringify(calls[0].body), /internal_chat_message_metadata_passthrough|synthetic/);
    assert.deepEqual((calls[0].body.messages as { role: string }[]).map(message => message.role), ["user", "assistant", "user"]);
    assert.deepEqual(body, original);
  }, stream ? 'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\n' : { choices: [{ message: { content: "hello" }, finish_reason: "stop" }] });
});

for (const stream of [false, true]) test(`Chat skips opaque encrypted reasoning and replays readable reasoning (${stream})`, async () => {
  const body = { stream, include: ["reasoning.encrypted_content"], input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
    { type: "reasoning", id: "rs_1", summary: [], content: null, encrypted_content: "gAAAA-synthetic-opaque" },
    { type: "reasoning", id: "rs_2", encrypted_content: "gAAAA-synthetic-opaque" },
    { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "hi" }] },
    { type: "reasoning", id: "rs_3", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: "gAAAA-synthetic-opaque" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "again" }] },
  ] };
  const original = structuredClone(body);
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify(body) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    const reply = await response.text();
    assert.ok(stream ? reply.includes("event: response.completed") : JSON.parse(reply).status === "completed");
    assert.deepEqual(calls[0].body.messages, [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: "again" },
    ]);
    assert.doesNotMatch(JSON.stringify(calls[0].body), /gAAAA|final_answer|<reasoning>/);
    assert.deepEqual(body, original);
  }, stream ? 'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\n' : { choices: [{ message: { content: "hello" }, finish_reason: "stop" }] });
});

for (const stream of [false, true]) test(`Chat reads Codex input items by projection and ignores unknown item fields (${stream})`, async () => {
  const future = { future_item_extension: { version: 3 } };
  const body = { stream, tools: [{ type: "function", name: "read", parameters: { type: "object" } }], input: [
    { type: "message", role: "user", end_turn: true, content: [{ type: "input_text", text: "hello" }], ...future },
    { type: "reasoning", summary: [{ type: "summary_text", text: "plan" }], signature: "synthetic", ...future },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{}", extra_content: { google: {} }, ...future },
    { type: "function_call_output", call_id: "call_1", name: "read", output: "done", ...future },
    { type: "input_text", text: "again", ...future },
  ] };
  const original = structuredClone(body);
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify(body) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    const reply = await response.text();
    assert.ok(stream ? reply.includes("event: response.completed") : JSON.parse(reply).status === "completed");
    assert.deepEqual((calls[0].body.messages as unknown[]).slice(-4), [
      { role: "user", content: "hello" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }], reasoning_content: "plan" },
      { role: "tool", tool_call_id: "call_1", content: "done" },
      { role: "user", content: "again" },
    ]);
    assert.doesNotMatch(JSON.stringify(calls[0].body.messages), /future_item_extension|synthetic|extra_content|end_turn/);
    assert.deepEqual(body, original);
  }, stream ? 'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\n' : { choices: [{ message: { content: "hello" }, finish_reason: "stop" }] });
});

test("Chat carries tool result images in a following user message, keeping tool content text-only", async () => {
  const image = "data:image/png;base64,aGVsbG8=";
  const call = (id: string) => ({ type: "function_call", call_id: id, name: "view_image", arguments: "{}" });
  const body = { stream: false, tools: [{ type: "function", name: "view_image", parameters: { type: "object" } }], input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "看圖" }] },
    call("call_1"), call("call_2"),
    { type: "function_call_output", call_id: "call_1", output: [{ type: "input_image", image_url: image, detail: "high" }] },
    { type: "function_call_output", call_id: "call_2", output: [{ type: "input_text", text: "attached" }, { type: "input_image", image_url: image }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "然後呢" }] },
    call("call_3"),
    { type: "function_call_output", call_id: "call_3", output: [{ type: "input_image", image_url: image, detail: "original" }] },
  ] };
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify(body) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    const note = { type: "text", text: "[VansPod] image output from the preceding tool result(s):" };
    assert.deepEqual((calls[0].body.messages as Array<{ role: string }>).filter(message => message.role !== "system" && message.role !== "assistant"), [
      { role: "user", content: "看圖" },
      { role: "tool", tool_call_id: "call_1", content: "[image]" },
      { role: "tool", tool_call_id: "call_2", content: "attached" },
      { role: "user", content: [note, { type: "image_url", image_url: { url: image, detail: "high" } }, { type: "image_url", image_url: { url: image, detail: "auto" } }] },
      { role: "user", content: "然後呢" },
      { role: "tool", tool_call_id: "call_3", content: "[image]" },
      { role: "user", content: [note, { type: "image_url", image_url: { url: image, detail: "high" } }] },
    ]);
  }, { choices: [{ message: { content: "hello" }, finish_reason: "stop" }] });
});

test("Codex web search becomes a Router search with the Classroom API Key and comes back as a Codex search result", async () => {
  const sample = codexSearchSample("search-query");
  const results = [
    { query: "台中 近期活動", title: "台中爵士音樂節", url: "https://example.com/jazz", text: "十月在市民廣場舉行。" },
    { query: "台中 近期活動", title: "Taichung Events", url: "https://example.com/events", text: "A list of events this month." },
  ];
  for (const adapter of ["chat", "responses"] as const) await withFakeRouter(() => ({ results }), async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter, path: `${sample.path}?client_version=0.162.1`, apiKey: "synthetic-key", body: JSON.stringify(sample.body) }, routerBaseUrl);
    assert.equal(response.status, 200);
    const reply = await response.json() as { encrypted_output: unknown; output: string; results: unknown };
    assert.deepEqual(Object.keys(reply).sort(), ["encrypted_output", "output", "results"]);
    assert.equal(reply.encrypted_output, null);
    for (const result of results) for (const part of [result.title, result.url, result.text]) assert.ok(reply.output.includes(part), part);
    assert.deepEqual(reply.results, [
      { type: "text_result", ref_id: "turn0search0", url: "https://example.com/jazz", title: "台中爵士音樂節", snippet: "十月在市民廣場舉行。" },
      { type: "text_result", ref_id: "turn0search1", url: "https://example.com/events", title: "Taichung Events", snippet: "A list of events this month." },
    ]);
    // Only the query strings leave: not the conversation, the model or the session id.
    assert.deepEqual(calls.map(call => [call.path, call.headers.authorization, call.body]), [["/v1/search", "Bearer synthetic-key", { queries: ["台中 近期活動"] }]]);
  });
});

test("Codex web search sends Router only the first three queries and names the commands it left out", async () => {
  const sample = codexSearchSample("search-query");
  const body = { ...sample.body, commands: { ...sample.body.commands, search_query: ["一", "二", "三", "四", "五"].map(q => ({ q })), open: [{ ref_id: "https://example.com" }], weather: [{ location: "Taichung" }] } };
  await withFakeRouter(() => ({ results: [] }), async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: sample.path, apiKey: "synthetic-key", body: JSON.stringify(body) }, routerBaseUrl);
    assert.equal(response.status, 200);
    const reply = await response.json() as { output: string; results: unknown };
    assert.match(reply.output, /No web search results/);
    assert.match(reply.output, /not supported in this classroom session and were not run: weather\./);
    assert.match(reply.output, /fetch it yourself\. Requested: https:\/\/example\.com /);
    assert.deepEqual(reply.results, []);
    assert.deepEqual(calls.map(call => call.body), [{ queries: ["一", "二", "三"] }]);
  });
});

test("Codex is told to read a page itself when it asks to open a URL, without contacting Router", async () => {
  const sample = codexSearchSample("open");
  // Reading a known URL is not Web Search, so a Class Session that does not allow Web Search still gets this reply.
  await withFakeRouter(() => new Failure(403, { error: { code: "web_search_disabled" } }), async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: sample.path, apiKey: "synthetic-key", body: JSON.stringify(sample.body) }, routerBaseUrl);
    assert.equal(response.status, 200);
    const reply = await response.json() as { encrypted_output: unknown; output: string; results: unknown };
    assert.match(reply.output, /fetch it yourself/);
    assert.ok(reply.output.includes("https://example.com"), reply.output);
    assert.match(reply.output, /only the page you asked for/i);
    assert.match(reply.output, /readable text/);
    assert.match(reply.output, /Do not follow links/);
    assert.doesNotMatch(reply.output, /not supported|Do not use shell commands/);
    assert.deepEqual([reply.encrypted_output, reply.results], [null, []]);
    assert.equal(calls.length, 0);
  });
});

test("Codex is told how to read a page for a search result id, a numbered link and a find, without contacting Router", async () => {
  const sample = codexSearchSample("open");
  const cases: Array<[Record<string, unknown>, RegExp[]]> = [
    [{ open: [{ ref_id: "turn0search0" }] }, [/The open command is not run for you/, /turn0search0 is result \[1\] of your latest web search results, so use the URL listed there/]],
    [{ open: [{ ref_id: "turn2search4" }] }, [/turn2search4 is result \[5\]/]],
    [{ open: [{ ref_id: "HTTPS://Example.com/A" }] }, [/Requested: HTTPS:\/\/Example\.com\/A /]],
    [{ click: [{ ref_id: "turn0fetch3", id: 17 }] }, [/The click command is not run for you/, /turn0fetch3 is not kept/, /Link numbers are not kept either/, /fetch the URL it points to/]],
    [{ find: [{ ref_id: "https://example.com/docs", pattern: "Annie Case" }] }, [/The find command is not run for you/, /Requested: https:\/\/example\.com\/docs /, /search its text for the pattern yourself/]],
    [{ open: [{ ref_id: "https://example.com", lineno: 120 }, { ref_id: "https://example.com" }], find: [{ ref_id: "turn0fetch3", pattern: "x" }] }, [/The open, find commands are not run for you/, /Requested: https:\/\/example\.com Fetch only/]],
  ];
  await withFakeRouter(() => ({ results: [] }), async (routerBaseUrl, calls) => {
    for (const [commands, expected] of cases) {
      const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: sample.path, apiKey: "synthetic-key", body: JSON.stringify({ ...sample.body, commands }) }, routerBaseUrl);
      assert.equal(response.status, 200);
      const { output } = await response.json() as { output: string };
      for (const pattern of expected) assert.match(output, pattern);
      assert.match(output, /To read another page, call open or click again/);
      assert.doesNotMatch(output, /not supported|Do not use shell commands/);
    }
    assert.equal(calls.length, 0);
  });
});

test("Codex keeps permission to read a page apart from a refusal in the same reply", async () => {
  const sample = codexSearchSample("search-query");
  const open = [{ ref_id: "https://example.com" }];
  const separate = /This is separate from the above: reading a page is not a web search, and asking to read a page is not retrying it\. To read a page, fetch it yourself\./;
  const send = async (commands: Record<string, unknown>, routerBaseUrl: string) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: sample.path, apiKey: "synthetic-key", body: JSON.stringify({ ...sample.body, commands }) }, routerBaseUrl);
    assert.equal(response.status, 200);
    return (await response.json() as { output: string }).output;
  };
  // The search is refused by the Class Session, the page can still be read.
  await withFakeRouter(() => new Failure(403, { error: { code: "web_search_disabled" } }), async (routerBaseUrl, calls) => {
    const output = await send({ ...sample.body.commands, open }, routerBaseUrl);
    assert.match(output, /not enabled for this class session/);
    assert.match(output, separate);
    assert.ok(output.indexOf("Do not retry this tool") < output.indexOf("This is separate from the above"), output);
    assert.equal(calls.length, 1);
  });
  await withFakeRouter(() => ({ results: [] }), async (routerBaseUrl, calls) => {
    const refused = await send({ open, finance: [{ ticker: "2330" }] }, routerBaseUrl);
    assert.match(refused, /were not run: finance\./);
    assert.match(refused, separate);
    assert.ok(refused.indexOf("tell the user this classroom session cannot do it") < refused.indexOf("This is separate from the above"), refused);
    assert.equal(calls.length, 0);
    // Nothing was refused, so there is nothing to set the permission apart from.
    assert.doesNotMatch(await send({ ...sample.body.commands, open }, routerBaseUrl), /separate from the above/);
  });
});

test("Codex web commands that neither search nor read a page get a clear unsupported result and never reach Router", async () => {
  const blank = codexSearchSample("search-query");
  const samples = [codexSearchSample("finance"), { ...blank, body: { ...blank.body, commands: { search_query: [], weather: [{ location: "Taichung" }] } } }];
  await withFakeRouter(() => ({ results: [] }), async (routerBaseUrl, calls) => {
    for (const [index, command] of ["finance", "weather"].entries()) {
      const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: samples[index].path, apiKey: "synthetic-key", body: JSON.stringify(samples[index].body) }, routerBaseUrl);
      assert.equal(response.status, 200);
      const reply = await response.json() as { encrypted_output: unknown; output: string; results: unknown };
      assert.match(reply.output, /not supported/);
      assert.ok(reply.output.includes(command), reply.output);
      assert.match(reply.output, /search_query/);
      assert.match(reply.output, /Do not use shell commands \(curl, wget, scripts\) to get that information some other way/);
      assert.deepEqual([reply.encrypted_output, reply.results], [null, []]);
    }
    assert.equal(calls.length, 0);
  });
});

test("Codex web search explains each Router failure differently in a result the model can read", async () => {
  const sample = codexSearchSample("search-query");
  const error = (code: string | null, type: string, message: string) => ({ error: { message, type, code, param: null } });
  // Router relays its search provider's HTTP status, so only the error code tells the cases apart.
  const cases: Array<[string, number, unknown, RegExp]> = [
    ["disabled", 403, error("web_search_disabled", "invalid_request_error", "此課堂未開放網路搜尋"), /not enabled for this class session/],
    ["rate limited", 429, error("web_search_rate_limited", "rate_limit_error", "搜尋太頻繁，請稍後再試"), /too many searches/],
    ["unavailable", 503, error("web_search_unavailable", "server_error", "網路搜尋目前無法使用"), /not available right now/],
    ["provider 429", 429, error(null, "upstream_error", "Upstream provider error synthetic-key"), /search failed/],
    ["provider 503", 503, error(null, "upstream_error", "Upstream provider error"), /search failed/],
    ["not JSON", 502, "<html>bad gateway</html>", /search failed/],
    ["malformed success", 200, { results: "none" }, /search failed/],
  ];
  const outputs = new Map<string, string>();
  for (const [name, status, reply, expected] of cases) await withFakeRouter(() => status === 200 ? reply : new Failure(status, reply), async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: sample.path, apiKey: "synthetic-key", body: JSON.stringify(sample.body) }, routerBaseUrl);
    // A non-2xx reply is fatal to the Codex turn, so the explanation travels as a successful search result.
    assert.equal(response.status, 200, name);
    const result = await response.json() as { encrypted_output: unknown; output: string; results: unknown };
    assert.match(result.output, expected, name);
    assert.deepEqual([result.encrypted_output, result.results], [null, []], name);
    assert.doesNotMatch(result.output, /synthetic-key/, name);
    assert.equal(calls.length, 1, name);
    outputs.set(name, result.output);
  });
  assert.equal(new Set(["disabled", "rate limited", "unavailable", "provider 429"].map(name => outputs.get(name))).size, 4);
  for (const name of ["provider 503", "not JSON", "malformed success"]) assert.equal(outputs.get(name), outputs.get("provider 429"), name);
  const disabled = outputs.get("disabled")!;
  assert.match(disabled, /這堂課沒有開放網路搜尋/);
  assert.match(disabled, /Do not retry/);
  assert.match(disabled, /Do not use shell commands \(curl, wget, scripts\) to search the web or crawl sites/);
  assert.doesNotMatch(disabled, /fetch web pages/);
  assert.match(disabled, /tell the user directly/i);
  assert.doesNotMatch(disabled, /another way|other way|instead|alternative|built-in|其他方式|改用|內建|Codex/i);
  // Router refused before a connection could be made at all.
  const unreachable = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "responses", path: sample.path, apiKey: "synthetic-key", body: JSON.stringify(sample.body) }, "http://127.0.0.1:1");
  assert.equal(unreachable.status, 200);
  assert.equal((await unreachable.json() as { output: string }).output, outputs.get("provider 429"));
});

test("Codex paths with no adapter are refused by name without contacting Router", async () => {
  for (const adapter of ["chat", "responses"] as const) await withRouter(async (routerBaseUrl, calls) => {
    const other = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter, path: "/v1/responses/compact", apiKey: "synthetic-key", body: "{}" }, routerBaseUrl);
    assert.equal(other.status, 400);
    assert.match((await other.json() as { error: { message: string } }).error.message, /尚未支援所選 adapter：\/v1\/responses\/compact/);
    assert.equal(calls.length, 0);
  }, {});
});

test("Chat keeps a compacted or extended Codex history usable instead of rejecting it", async () => {
  const body = { stream: false, tools: [{ type: "function", name: "read", parameters: { type: "object" } }], input: [
    { type: "compaction", encrypted_content: "gAAAA-synthetic-opaque" },
    { type: "context_compaction" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello", future_part_extension: 1 }, { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=", file_id: null, future: 1 }] },
    { type: "reasoning", summary: [{ type: "summary_text", text: "plan", future_part_extension: 1 }] },
    { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "x" } },
    { type: "future_item_type", payload: { any: "thing" } },
    { type: "future_item_type", role: "assistant", content: [{ type: "output_text", text: "future" }] },
    { type: "agent_message", author: "worker", content: [{ type: "input_text", text: "done" }] },
    { type: "agent_message", author: "worker" },
    { type: "function_call", call_id: "call_1", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "call_1", output: [{ type: "input_text", text: "ok" }, { type: "encrypted_content", encrypted_content: "gAAAA-synthetic-opaque" }] },
  ] };
  const original = structuredClone(body);
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify(body) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((calls[0].body.messages as Array<{ role: string }>).filter(message => message.role !== "system"), [
      { role: "user", content: "[earlier conversation was compacted; the summary is stored in a format this model cannot read]" },
      { role: "user", content: [{ type: "text", text: "hello" }, { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=", detail: "auto" } }] },
      { role: "user", content: "done" },
      { role: "user", content: "(sub-agent message received)" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "ok[encrypted content omitted]" },
    ]);
    assert.doesNotMatch(JSON.stringify(calls[0].body), /gAAAA|future|web_search/);
    assert.deepEqual(body, original);
  }, { choices: [{ message: { content: "hello" }, finish_reason: "stop" }] });
});

for (const stream of [false, true]) test(`Chat accepts Codex reasoning context while preserving effort and source data (${stream})`, async () => {
  const body = { input: "hello", stream, reasoning: { effort: "medium", summary: "auto", context: { source: "synthetic" }, future_reasoning_extension: true } };
  const original = structuredClone(body);
  await withRouter(async (routerBaseUrl, calls) => {
    const response = await sendRouter({ client: "codex", target: "router", model: "allowed", adapter: "chat", path: "/v1/responses", apiKey: "synthetic-key", body: JSON.stringify(body) }, routerBaseUrl);
    assert.equal(response.status, 200, await response.clone().text());
    const reply = await response.text();
    assert.ok(stream ? reply.includes("event: response.completed") : JSON.parse(reply).status === "completed");
    assert.deepEqual(calls[0].body, { model: "allowed", messages: [{ role: "user", content: "hello" }], stream, reasoning_effort: "medium" });
    assert.deepEqual(body, original);
  }, stream ? 'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\n' : { choices: [{ message: { content: "hello" }, finish_reason: "stop" }] });
});
