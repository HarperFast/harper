---
id: overview
title: Models
sidebar_position: 10
sidebar_label: 'Overview'
---

<!-- Source: harper resources/models/Models.ts, resources/models/types.ts, resources/models/bootstrap.ts (v5.1) -->

<VersionBadge version="v5.1.0" />

Harper provides a unified API for calling AI models — text embeddings, text generation, and typed decisions — from application code. Models are configured by an operator under logical names; application code requests a model by its logical name and Harper routes the call to the configured backend (Ollama, OpenAI, Anthropic, or Amazon Bedrock) — or to a [custom backend](./backends#custom-backends) a component registers. Swapping providers is a configuration change, not a code change — [Local Development](./local-development) uses this to run the same application against local models in development and hosted providers in production. A logical name can also name an ordered group of backends to try, and calls can require specific capabilities — see [Routing & Fallback](./routing).

The API is exposed as a single process-wide `models` object:

```javascript
import { models } from 'harper';

const [vector] = await models.embed('What is Harper?');
const reply = await models.generate('Describe the Harper resource API in one sentence.');
const route = await models.decide(ticket.body, { enum: ['billing', 'refund', 'bug', 'other'] });
```

The same object is available as `scope.models` in component scopes and as the `models` global. All three refer to the same instance.

The API surface is eight methods:

| Method                                                             | Purpose                                                                                            |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| [`models.embed(input, options?)`](./api#embed)                     | Convert text to embedding vectors                                                                  |
| [`models.generate(input, options?)`](./api#generate)               | Generate a completion for a prompt or chat                                                         |
| [`models.generateStream(input, options?)`](./api#generatestream)   | Stream a completion as it is produced                                                              |
| [`models.decide(state, schema, options?)`](./api#decide)           | Choose from a closed set, with a probability distribution over it                                  |
| [`models.getDecision(id)`](./api#getdecision)                      | Read a decision recorded with `persist: true`, and what was recorded about it since                |
| [`models.recordOutcome(id, outcome)`](./api#recordoutcome)         | Record what actually happened for a decision recorded with `persist: true`                         |
| [`models.calibrate(budgets?)`](./calibration#calibrate)            | From v5.3.1, fit calibrations from recorded outcomes now                                           |
| [`models.getCalibrations(filter?)`](./calibration#getcalibrations) | From v5.3.1, read how reliable each population's decisions are, and the correction applied to them |

Generation supports [tool calling](./tool-calling), including a built-in agent loop (`toolMode: 'auto'`) that resolves tool calls in-process. Decisions are served by [decision backends](./backends#decision-backends), including a built-in adapter that scores the allowed values from any configured generative model's log-probabilities where the model exposes them, and votes over structured completions otherwise. Tables can compute embedding vectors automatically at write time with the [`@embed` schema directive](../database/schema#embed), and vectors can be searched with [HNSW vector indexes](../database/schema#vector-indexing); the [`@decide` schema directive](../database/schema#decide) likewise stores a typed decision and its probability whenever a source field is written. New to decisions? Begin with [Start here: typed decisions](#start-here-typed-decisions). Every model call is recorded for [observability and usage accounting](./analytics).

Configured models are also reachable over HTTP by OpenAI-compatible clients through the [OpenAI-Compatible Gateway](./openai-gateway).

## Start here: typed decisions

<VersionBadge version="v5.3.0" />

`decide()` answers a question with one value from a list you give it, plus how likely each value is. Use it for routing, moderation, triage, and yes/no checks. Most applications need only the four steps below. The [API reference](./api#decide) covers everything else.

**1. Configure one decision model.** A decision model sits on top of a generative model. This is the smallest working configuration:

```yaml
models:
  generative:
    default:
      backend: openai
      apiKey: ${OPENAI_API_KEY}
      model: gpt-4o
  decision:
    default:
      backend: generative
      generative: default
```

With OpenAI, a decision whose fields each have at most 20 allowed values costs one scoring call per field. If any field has more, or the model cannot score, the whole decision is asked `samples` times (default 5) and the answers are counted, which multiplies the token cost. [Generative decision adapter](./backends#generative-decision-adapter) has the details.

**2. Make a decision.** Call `decide()` from code. Here `ticket` is a record your application has loaded, and `route` and `sendToReview` in the next steps stand for your own handling:

```javascript
import { models } from 'harper';

const queues = {
	enum: ['billing', 'refund', 'bug', 'other'],
	description: 'Which queue should handle this support ticket?',
};
const decision = await models.decide(ticket.body, queues);
```

`decision.value` is the chosen queue, and `decision.probability` is how likely it is.

Or have a table decide whenever a record is written, with the [`@decide` directive](../database/schema#decide):

```graphql
type Ticket @table {
	id: Long @primaryKey
	body: String
	route: String @decide(source: "body", values: ["billing", "refund", "bug", "other"], confidence: "routeConfidence")
	routeConfidence: Float @indexed
}
```

The directive calls the model on every write that carries a non-null `body`, so it costs one decision per such write.

**3. Act on the probability, and send the rest to a person.** Pick a threshold, automate above it, and route everything below it to review:

```javascript
if (decision.probability >= 0.8) await route(ticket, decision.value);
else await sendToReview(ticket, decision);
```

With the directive, apply the same rule to the stored `route` and `routeConfidence`.

`decision.calibrated` is `false` for the built-in adapter. Its probability ranks the choices well, but it is not a measured frequency: 0.8 does not mean the decision is right 80% of the time. Start with a cautious threshold and adjust it once you know how often decisions above it turn out right, which is what step 4 is for. From v5.3.1, with [calibration](./calibration) turned on, Harper measures that for you from the outcomes you record, corrects later probabilities, and reports which threshold covers how much traffic at what error rate.

**4. Record outcomes only when you will use them.** By default nothing is stored beyond the per-call log, and the result has no `id`. When you want to check decisions against what really happened, add `persist: true` to the step 2 call and keep the decision's `id` with what you did:

```javascript
const decision = await models.decide(ticket.body, queues, { persist: true });
if (decision.probability >= 0.8) await route(ticket, decision.value, decision.id);
else await sendToReview(ticket, decision);
```

If `route` saved the id on the ticket as `decisionId`, report the queue a person later confirms against it:

```javascript
await models.recordOutcome(ticket.decisionId, { truth: { kind: 'value', value: ticket.confirmedQueue } });
```

For a table, add a `decision` field to the directive; it receives the id. [Recording decisions](./api#recording-decisions) compares the two modes, and [Analytics](./analytics#durable-decisions) shows how to query what was recorded. Record the truth for a random sample of decisions as well as the ones people happened to review, so the record reflects all of your traffic.

## Configuration

<VersionBadge type="changed" version="v5.3.0" />

Models are configured in the `models` section of `harper-config.yaml`, split by capability into `embedding`, `generative`, and `decision` maps. Each key is a logical model name; each entry names a `backend` plus backend-specific settings:

```yaml
models:
  embedding:
    default:
      backend: ollama
      host: localhost:11434
      model: nomic-embed-text:latest
  generative:
    default:
      backend: openai
      apiKey: ${OPENAI_API_KEY}
      model: gpt-4o
    fast:
      backend: ollama
      model: mistral:7b
  decision:
    default:
      backend: generative
      generative: default
      samples: 5
```

The logical name `default` is used when application code does not pass an explicit `model` option. Calling a logical name that is not configured throws an error.

See [Backends](./backends) for the full set of configuration fields supported by each backend.

### Pricing

<VersionBadge version="v5.4.0" />

A `generative` entry can declare what you pay for its model, so Harper can put a dollar figure on each call. Harper ships no prices of its own: the rates are yours to keep current.

```yaml
models:
  generative:
    default:
      backend: openai
      apiKey: ${OPENAI_API_KEY}
      model: gpt-4o
      pricing:
        inputPerMtok: 2.5 # USD per million prompt tokens
        outputPerMtok: 10 # USD per million completion tokens
```

Each `generate()` call is priced at the rates of the entry that served it, and the result carries `costUsd`. With `toolMode: 'auto'`, the result's `costUsd` covers the final round only, like its `usage`. A call that fell back to another entry in a [fallback group](./routing#fallback-groups) is priced at that entry's rates, not the requested one's. A call has no `costUsd` when the entry that served it declares no `pricing`, or when the provider did not report both a prompt and a completion token count.

The two rates are the only cost inputs Harper uses. Discounts for cached prompt tokens, long-context surcharges and provisioned capacity are not, so set rates that match what an average call costs you, or rates that overestimate it if the figure backs a cap. Streaming calls (`generateStream()`) are not priced.

The price is read by [`maxCostUsd`](./tool-calling#options) on `toolMode: 'auto'` calls and by the [built-in agent's `maxCostUsd`](../configuration/options#agent-spend-caps). `pricing` is accepted only on `generative` entries; on an `embedding` or `decision` entry it fails configuration validation. A price change applies on config reload, except on an entry whose `backend` is a module rather than a built-in, which takes it on restart like any other change to that entry. It does not affect [calibration](./calibration).

### Credentials

String values in model entries support environment-variable indirection with `${VAR_NAME}` syntax, resolved at startup. Use this for API keys rather than placing the literal key in the configuration file — Harper logs a warning at startup when a credential field contains a literal value. If the referenced environment variable is unset, the placeholder is left as-is; for credential fields the backend rejects the unresolved placeholder at startup, while fields without such validation (such as `host` or `model`) carry the literal placeholder into requests — surfacing as per-request failures rather than a startup error. The OpenAI embedding [`inputPrefixes`](./backends#embedding-task-prefixes) fields also reject unresolved placeholders at registration; on reload, the previous entry keeps serving. Indirection applies to string-typed fields only; numeric fields such as `requestTimeoutMs` must be literal values.

The variable can also come from the [secrets store](../security/secrets.md): a global secret (`set_secret` with `processEnv: true`) named `VAR_NAME` supplies the value, so the key does not have to be in the deployment's environment. A real environment variable of the same name takes precedence. Harper reads stored secrets at startup, so a secret that is set, changed or deleted while Harper runs reaches the model when Harper is next stopped and started. An in-band [`restart`](../operations-api/operations.md#restart) delivers a newly set secret but keeps the old value of one that was already set; see [How each tier sees a change](../security/secrets.md#how-each-tier-sees-a-change).

<VersionBadge type="changed" version="v5.5.0" /> A `restart_service` of `http_workers` also re-reads the store, and re-applies the `models` block on the main thread as well as in the new workers. An entry whose `${VAR_NAME}` now resolves to a different value is rebuilt with it, whether the value comes from a stored secret or from the environment. An entry whose credential field names a variable that is no longer set or is now empty, such as a deleted secret or one set to an empty value, is removed with a warning rather than left sending the old value: calls to it fail as they would for an entry that never registered, until a later reload finds the variable set again. A backend an application installed under the same name is left in place. An entry whose `backend` is a module rather than a built-in is the exception: like any other change to it, a changed or deleted credential reaches its main-thread instance when Harper is next stopped and started, and the reload logs a warning saying so. Earlier releases rebuilt only the workers' entries, so a model called from the main thread kept the old credential until Harper restarted. None of this applies to a secret whose old value an in-band restart carried over: see [How each tier sees a change](../security/secrets.md#how-each-tier-sees-a-change).

### Startup behavior

Model entries are registered when Harper boots, before components load, so `models` is usable from component initialization onward.

Model entries are validated with the rest of the configuration file at startup: a structurally invalid entry — a missing required field such as `apiKey`, an unrecognized field name, or a wrong value type — fails configuration validation and prevents Harper from starting, like any other configuration error. Errors at registration time (for example, an unrecognized `backend` name) are logged and skipped without blocking startup or other model entries.
