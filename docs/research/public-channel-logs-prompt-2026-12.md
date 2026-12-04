# Finding a public channel's log from another conversation

Date: 2026-12-04.

## Production failure

A person asked mikan in a direct message to summarize a public channel. Every office's sandbox mounts every public channel's office read-only at `/workspace/public/<office-key>/` (ADR 0008), and that office's `log.jsonl` held the channel's top-level messages and thread replies. The model did not use it: in four tries it called OpenConnector's Slack actions, found no Slack connection, and answered that it could not read the channel. The prompt named the `public/<office-key>/` directory and listed the channel's ID and name, but nothing said how a channel maps to an office key (`v1-slack-<lowercased channel id>-<hash>`).

## Options

| Option                                                                              | Prompt cost                                                                                             | Notes                                             |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| List each readable public channel's directory in the channel table                  | about 55 characters per channel; production has 198 public offices, about 11,000 characters per request | Exact, but costly and grows with the deployment   |
| One sentence with the naming rule and the command that finds the directory (chosen) | about 170 characters                                                                                    | The model finds the directory itself              |
| A tool that reads another conversation's log                                        | new code                                                                                                | Not needed while the mount already gives the file |

## Eval

`.workspace/channel-read-eval/eval.ts`: the production system prompt built by `buildSystemPrompt` for a direct-message office with five public channel offices, a real model (OpenRouter `openai/gpt-6-luna`, the Slack E2E model; production uses a different model through its own gateway), tools `bash` and `read` over a fake file system holding the channel's log, and `codemode` over an OpenConnector with no Slack connection, as in production. Question: summarize the channel's video demo requests. Six runs per prompt.

|                                          | Without the sentence (main) | With the sentence |
| ---------------------------------------- | --------------------------- | ----------------- |
| Read the channel's `log.jsonl`           | 0 / 6                       | 6 / 6             |
| Tried the OpenConnector Slack connection | 6 / 6                       | 0 / 6             |
| Answered with the channel's requests     | 0 / 6                       | 6 / 6             |

With the sentence, the first call was `ls /workspace/public | grep -i <channel id>` or an equivalent `find`, followed by reading or grepping `log.jsonl`.
