# Providers and models

[← One Code user guide](README.md)

One Code talks to each model provider natively, so you choose the provider
and the model, and you can change either one during a session. This page
covers connecting a provider, storing a key, switching models, how One Code
picks models for its side roles, and web search on providers without a
search API.

## Connect your first provider

If you haven't connected a provider yet, the banner shows `model none`
and points you at `/login`. Run it to sign in with a supported account,
such as ChatGPT, or enter a provider's API key.

```bash
cd your-project
onecode
# then, inside One Code:
/login
```

Alternatively, set the provider's key as an environment variable before
launching. One Code picks it up and no `/login` is needed.

Two providers hand out free models you can try at no cost:

- **OpenCode Zen** ([opencode.ai/zen](https://opencode.ai/zen)): sign up and
  copy your API key. A free model is `deepseek-v4-flash-free`.
- **OpenRouter** ([openrouter.ai](https://openrouter.ai)): sign up and create
  a key, or sign in from inside One Code with no key copying. Free models
  carry a `:free` suffix, such as `nvidia/nemotron-3-ultra-550b-a55b:free`.

pi stores credentials in its agent directory (`~/.onecode/agent/` under
the bundled app). `/logout` removes them.

## Store keys as environment variables

pi reads provider keys from the environment, so you can set them once:

| Provider | Environment variable |
|---|---|
| Anthropic | `ANTHROPIC_API_KEY` |
| OpenAI | `OPENAI_API_KEY` |
| Google | `GEMINI_API_KEY` |
| OpenCode Zen | `OPENCODE_API_KEY` |
| OpenRouter | `OPENROUTER_API_KEY` |

Other providers pi supports follow the same pattern; see pi's provider
documentation for the full list.

## Switch models

Run `/model` to see the models available from your connected providers and
pick one, or pass `--model provider/model-id` at launch. **ctrl+p** cycles
through models. The switch takes effect on your next message, so you can
start a task on one model and finish it on another.

Every interactive `/model` choice is saved as pi's default, so the next
session starts on the same model. A `--model` flag wins for that session
without changing the saved default.

Changing the model re-caches the conversation, so the next request costs
more than usual.

## Run a cheap model with a frontier model

Because each provider is native, different parts of the same session can
run on different models:

- **Switch as the task changes.** Use `/model` to move between a cheap model
  for routine work and a stronger one for the hard parts.
- **A cheaper subagent tier.** Subagents, workflow agents, the auto-mode
  classifier, and the reader model behind web fetch and recaps all run on
  their own model. One Code picks these automatically; see the next section.
  `/subagent` sets the subagent default by hand, and `/auto-mode model` the
  classifier.

This matters most for `ultracode` workflows, which fan work out across many
agents at once. Running those agents on a cheap tier keeps a large fan-out
affordable while the parent session stays on a frontier model.

## Automatic model selection

For its side roles, One Code chooses a model from the **same provider** as
your session; automatic picks never send your data to another provider. Each
role has its own rule, built on the model tiers that
[Prompting adapts to the model](#prompting-adapts-to-the-model) describes:

- **Subagents and the classifier** first check a pairing table for the
  models people use most. Each pair comes from measured scores and prices,
  so a pick is the cheapest model of the same vendor that comes close enough
  to your main model. Subagents get a looser bar than the classifier, which
  judges your tool calls with thinking off. The table uses scores checked on
  2026-12-26.

  | Main model | Subagents | Classifier |
  |---|---|---|
  | Opus 5.6 | Sonnet 5.6 | main model |
  | Fable 5.2, Opus 5.5 | Sonnet 5.6 | Sonnet 5.6 |
  | Sonnet 5.5 | main model | Haiku 5.5 |
  | Opus 5 | Haiku 5.5 | Haiku 5.5 |
  | GPT-6.3 Astra, GPT-6.2 Astra, GPT-6 Astra | GPT-6.1 Terra | GPT-6.2 Sol |
  | GPT-6.2 Sol | GPT-6.1 Terra | main model |
  | GPT-6.1 Sol, GPT-6 Sol | GPT-6.1 Terra | GPT-6.1 Terra |
  | GPT-5.6 Terra, GPT-5.6 Luna | GPT-6 Luna | GPT-6 Luna |
  | Gemini 4 Neon, Gemini 4 Carbon | Gemini 4 Hydrogen | main model |
  | Gemini 4 Argon | Gemini 4 Hydrogen | Gemini 4 Hydrogen |
  | GLM-5.4, GLM-5.3 | GLM-5.3 Flash | GLM-5.3 Flash |
  | MiMo V2.6 Pro | MiMo V2.6 Flash | MiMo V2.6 Flash |
  | MiniMax M3 | MiniMax M3.1 Flash | MiniMax M3.1 Flash |
  | Muse Wonder, Muse Glimmer 1.5 | Muse Ember 1.1 | Muse Ember 1.1 |
  | Kimi K3.1 Pro | Kimi K3.2 Flash | Kimi K3.2 Flash |
  | Tencent Hy4 | Tencent Hy4 Flash | Tencent Hy4 Flash |
  | Mistral Large 4 | Mistral 5 Flash | Mistral 5 Flash |
  | Qwen4 Max | Qwen4 35B A3B | main model |
  | Qwen3.8 Max (0902) | Qwen4 Max | Qwen4 Max |

  Sonnet 5.6, Haiku 5.5, GPT-6.1 Terra, GPT-6 Luna, Gemini 4 Hydrogen, Gemini
  Helium, DeepSeek V4.1 Flash (1017 and 1214), GLM-5.3 Flash, MiMo V2.6 Flash,
  MiniMax M4 and M3.1 Flash, Muse Ember 1.1, Kimi K3.2 Flash, Tencent Hy4
  Flash, Mistral 5 Flash, Qwen4 35B A3B, Grok 4.7 and Step 5 keep their own
  model for both: no cheaper model of theirs comes close enough. Both models in
  a pairing need published scores.
  Your provider must serve the paired model. When your provider lists both
  prices, the paired model must cost no more than your main model. A pairing
  can also work on a flat-rate plan without list prices. A classifier must
  have room for your session's whole context window.
- **When no pairing applies**, One Code looks for the cheapest model in your
  session's tier or above that costs less than your main model. It uses this
  rule when your model has no row, your provider doesn't serve the paired
  model, or the pair fails the price or capability checks.
  If your provider serves an eligible model from the same vendor released
  after the table's date, this rule applies to that vendor until the next
  table update. If nothing qualifies, your own model does the job.
- **The reader** picks the lowest-priced eligible non-tiny alternative on
  your provider, or your session model if none qualifies. One Code uses
  this choice for web fetch answers, standalone recaps, and session titles.

You can choose the subagent and classifier models yourself with `/subagent`
and `/auto-mode model`. Naming a model is choosing it, even on another
provider. One Code still tells you when a choice looks off, when you make it
and again when a session starts (for the classifier, only when auto mode is
on):

- **A newer model is available** in the same line at about the same price.
  For example, OpenAI lists GPT-6.2 Sol as a cheaper upgrade from GPT-5.6 Sol.
  You also see upgrade suggestions when you pick an older main model with `/model`.
- **The model is far weaker than your session's**: two or more tiers below
  it, like a cheap-tier classifier for a frontier session.
- **The classifier's context window is smaller than your session's.** It
  still screens, but once the conversation outgrows it, each call asks for
  your approval until you `/compact`.
- **The classifier is a moving alias or an experimental build**, like a
  `-latest` id. The model behind it can change without notice, and your
  permission checks change with it. Automatic selection never picks one.

`suggestNewerModels: false` in `~/.onecode/settings.json` turns off the
newer-model notices; the others can't be turned off. `/doctor report`
lists them all under the model they apply to.

For subagents, you can use the aliases `sonnet`, `haiku`, `opus`, and
`fable`. Each selects a matching model on your session's provider and route
when one is available. Otherwise `haiku` selects the cheapest eligible
non-tiny model, `sonnet` the cheapest workhorse or frontier model, and
`opus` and `fable` your main model. For the classifier, select a model
with `/auto-mode model` or give its full ID, such as
`/auto-mode model anthropic/claude-sonnet-5-5`.

In the subagent and classifier model settings, a name with a slash means
`provider/model-id`. To use a gateway, include its name before the full
model ID, as in `openrouter/meta-llama/llama-3.3-70b-instruct`.

An automatic pick is always a model the public catalogs know and consider
current. It skips a model that a newer one from the same vendor replaces at
about the same price, one more than two years older than its vendor's newest
release, and anything deprecated or unable to call tools. The price-based
rule also skips unpriced alternatives.
Provider aliases such as `:free` or `:online` variants are skipped too.

`/doctor report` shows how One Code selects a model for each role.
`/doctor presets` offers three coordinated presets. See
[Model presets](doctor.md#model-presets).

## Prompting adapts to the model

One Code classifies every model into one of four prompt tiers and adjusts
the system prompt to match:

| Tier | Models | Prompt |
|---|---|---|
| Frontier | Opus 4.8 and later, Sonnet 5.5 and later, every Fable, Haiku 5 and later, OpenAI's GPT-6 Astra and Sol and later, and Google's Gemini 4 Neon, Carbon and Hydrogen and later. | A short, terse prompt. |
| Workhorse | A vendor's large current models. | A full, detailed prompt. |
| Cheap | A vendor's smaller models, and large ones a year or more behind its newest. | The full prompt, with longer, more explicit tool descriptions. |
| Tiny | Small models: under 40 billion parameters, or, when the size isn't published, a name with `nano`, `micro`, `lite` or `tiny` in it. | The cheap tier's prompt plus extra scaffolding. |

Frontier is a fixed list, decided by model version. These models count as
frontier when you reach them through the lab itself or through a gateway
that forwards to the lab:

- Anthropic's models through Anthropic, OpenRouter, Vercel AI Gateway or
  Cloudflare AI Gateway.
- OpenAI's models through OpenAI, OpenAI Codex, Azure, OpenRouter, Vercel
  AI Gateway or Cloudflare AI Gateway.
- Google's models through Google, Google Vertex, OpenRouter or Vercel AI
  Gateway.

On any other provider they keep their catalog tier, and so do a gateway's
batch endpoints and `~...-latest` aliases, which don't name a fixed model.
A smaller variant of a frontier line, with `nano`, `mini`, `lite` or
`flash` in its name or a size under 40 billion parameters, is never
frontier. Neither is Gemini 4 Argon. Haiku 5 and later get
the frontier prompt only: when One Code picks a model for subagents or the
classifier, or decides how strict the permission gate is, a Haiku counts at
its catalog tier, so it never stands in for Opus. Everything else
comes from three public catalogs: [models.dev](https://models.dev) for
release dates and prices, OpenRouter's model list, and Hugging Face for
parameter counts. Each model is compared with its own vendor's current
lineup, not with other vendors:

- When every current model of a vendor publishes its size, size decides: a
  model is workhorse when it has at least half the parameters of the
  vendor's largest current model.
- Otherwise price decides, for all of that vendor's models: a model is
  workhorse when its price is at least 30 percent of the median price of
  the vendor's current models. The median keeps a premium `-pro` or `-fast`
  model from setting the bar.
- When price decides and a vendor has fewer than three current priced
  models, there's nothing to compare against, so its models count as cheap.
- A workhorse model more than a year older than its vendor's newest
  workhorse model drops to cheap. Age never makes a model tiny.

A model no catalog knows is tiny when its name gives a small size (`27b`)
or one of those small-model words, or when it has no price or runs on a
custom provider. Otherwise it's cheap.

One Code ships with a copy of all three catalogs. When an interactive
session starts, it checks whether the catalogs are more than a day old
and refreshes them in the background if needed. A one-shot `-p` run reads
the copy on disk at startup. You can also check for a refresh with
`/doctor report`. Readers, workflow agents and permission checks use the
refreshed catalog on their next lookup.

An ordinary subagent keeps its automatic default after a catalog refresh.
One Code picks again when you start a session, change the session model,
or change the subagent default. It also picks again if your provider reports
that a model is unavailable for your account. After a refresh,
`/subagent status` and `/doctor report` can show the model a fresh selection
would use while ordinary subagents still use their earlier default.
The prompt tier and automatic classifier pick up refreshed data when you
start a session or switch models. To turn off catalog downloads, set
`"refreshModelCatalog": false` in `~/.onecode/settings.json` or set
`PI_OFFLINE=1`.

If you disagree with a tier, set it yourself in `~/.onecode/settings.json`.
For each model, One Code first looks up `provider/model-id`, then the
exact model ID, including any slashes. For example, `openai/gpt-6-astra`
matches the direct OpenAI model and OpenRouter's model with that ID.
Set `openrouter/openai/gpt-6-astra` to give the OpenRouter model a
different tier.

```json
{
  "modelTiers": {
    "openrouter/qwen/qwen3.8-max-0902": "workhorse",
    "glm-5.3-flash": "cheap"
  }
}
```

This setting is read from your user settings only, never from a project.
`ONECODE_PROMPT_TIER` forces one tier for the session's prompt when you want to
experiment. `/doctor report` shows the tier in use and the rule that set it.

The tier also decides which permission shortcuts apply in auto and
accept-edits modes (see [What is approved without a classifier
call](permissions-modes-and-auto-mode.md#what-is-approved-without-a-classifier-call)).
`ONECODE_PROMPT_TIER` never changes the permission checks; `modelTiers` does,
because it states what the model is.

## Web search on providers without a search API

One Code first tries your provider's own web search when it has one
(Anthropic, OpenAI, Gemini, or xAI). If that search fails, or if your
provider has no native search, One Code tries the following services in
order. For example, OpenRouter models that use the Chat Completions API
use this fallback.

1. **Brave Search**, when `BRAVE_SEARCH_API_KEY` is set.
2. **Tavily**, when `TAVILY_API_KEY` is set.
3. **Exa's free keyless endpoint** can answer when you have no key or when
   the configured services fail. Exa rate-limits this endpoint. One Code
   labels every Exa result. In the terminal, you also see a warning the
   first time Exa answers in a session.

Both Brave and Tavily have free tiers. If you would rather not use
environment variables, put the keys in `~/.onecode/settings.json`:

```json
{
  "webSearch": {
    "apiKeys": { "brave": "…", "tavily": "…" },
    "order": ["tavily", "brave", "exa-free"]
  }
}
```

`order` is optional. A backend that fails is skipped and the result says
so. Web fetch works on every provider; it never depends on a search API.

## OpenRouter hosts and precision

OpenRouter serves an open model through many hosting companies, and it picks
one for you, the cheapest first. One Code doesn't remove any host from that
pick. Which hosts serve your model is your choice. What One Code does is tell
you when a host is worth leaving out:

- **Reduced precision.** Some of the cheapest hosts run a model below fp8
  (fp4, for example), which can make it weaker. When such a host serves a
  reply, One Code names it and its precision, once per host and model.
- **Cache misses.** Most hosts read back nearly all of your previous prompt.
  A few read almost none of it, so every request pays the full input price.
  When the host serving your session misses the cache on three replies in a
  row, One Code names it once, with the tokens it sent again and, when the
  model's prices are known, what that cost.
- **Damaged tool calls.** When a host sends a tool call that is cut off or
  garbled, or stops sending data, One Code blocks the call, stops the turn
  and names the host.

`/doctor report` also shows which host served your last reply and, when
OpenRouter lists it, the precision that host runs the model at. The precision
notice doesn't apply to Claude models on OpenRouter.

### Leave a host out

Each notice names the host and the file to edit. To leave a host out for one
model, put it in that model's `ignore` list in pi's `models.json`:

```json
{
  "providers": {
    "openrouter": {
      "modelOverrides": {
        "qwen/qwen3.8-27b": { "compat": { "openRouterRouting": { "ignore": ["<host>"] } } }
      }
    }
  }
}
```

To leave it out of every request on your account, add it to the ignored
providers in your OpenRouter account settings.

### Accept only some precisions

To keep every reduced-precision host out without naming them, list the
precisions you accept. `unknown` keeps the hosts that don't state one; without
it, a model whose only hosts state none fails every request. Set on the
`openrouter` provider, the routing counts for every model:

```json
{
  "providers": {
    "openrouter": {
      "compat": { "openRouterRouting": { "quantizations": ["fp8", "bf16", "fp16", "fp32", "unknown"] } }
    }
  }
}
```

### If you pin one host

Prefer `ignore` or `quantizations` over `only`. With `only`, every request
fails while that one host is down or stops serving the model, and a host can
drop a model or one precision of it at any time (an `only` entry such as
`deepinfra/bf16` stops matching the day the host serves the model at fp8
only). When your routing leaves a model no host, the error names the routing
you set, a few of the hosts that serve the model now, and the file to edit.

One Code also keeps a short list of hosts it measured missing the cache.
Its background calls (the auto-mode classifier, the web page reader, `/btw`,
recaps and session titles) skip them by default: each picks its own host, and
nothing would tell you if that host kept missing the cache. Your own session
doesn't skip them. Set `ONECODE_OPENROUTER_IGNORE_HOSTS=1` to skip them there
too, or `=0` to skip them nowhere.

## Provider notes

- Verification has focused on Anthropic, OpenAI, and OpenRouter. Other
  providers are less exercised.
- Some models reject request options others accept (a temperature, a
  reasoning setting). One Code sends minimal options to its side calls for
  this reason, and a side call that still fails does so loudly: a
  classifier that can't answer blocks the action; a reader that fails
  returns the raw page.
- Interactive sessions request the provider's extended prompt cache (one
  hour on Anthropic). Subagents and one-shot runs use the short default.
  See [The prompt cache](sessions-and-context.md#the-prompt-cache).
