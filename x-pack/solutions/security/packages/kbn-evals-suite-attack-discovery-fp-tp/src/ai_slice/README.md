# AI-tooling slice

A small labelled set for detections over AI tooling, kept apart from the FP/TP scenarios and their verdict rules. It labels four dataset folders of [splunk/attack_data](https://github.com/splunk/attack_data) (Apache License 2.0) at commit `6bb3c1b8aaf0023cc8bda4d6db8e6e7aab3ea85f`:

| Folder | File | Unit | Items | Attack | Negative | Not scored |
| --- | --- | --- | --- | --- | --- | --- |
| `mcp` | `mcp.log` (MCP JSON-RPC from filesystem, database and repository servers) | Time window of inbound calls | 18 | 9 | 9 | 0 |
| `m365_copilot` | `copilot_prompt_logs.csv`, `m365_copilot_access.log` | Prompt row; one sign-in group | 37 | 6 | 28 | 3 |
| `aws_bedrock_claude` | Seven `.ndjson` files, one per Splunk detection | Record | 237 | 25 | 92 | 120 |
| `ollama` | `server.log`, `app.log` | Line range | 4 | 0 | 0 | 4 |

Items point into the files by timestamp, row, record or line and copy none of their content. Each item has a label, MITRE ATLAS technique ids (ATLAS-2026.11) for attacks, a rationale and the Splunk `security_content` detections that read the same data.

## Labels

- `attack` items are the positives; `benign` and `test_harness` items are the negatives.
- `anomaly` items are risky but not an attack on their own (a non-compliant device, a hostile tone, a credential pasted into a prompt, a token spike, a crash). `context` items are neither. Both are reported when flagged and count toward neither precision nor recall.

All labels are our own reading of the data. The Splunk detections are an independent reference, not the gold, and their MITRE ATT&CK tags are not carried over.

## Scoring

`scoreAiSlice(items, hits)` takes a detector's hits (a file plus a timestamp, row, record or line) and flags an item when at least one hit falls inside it. It reports attacks detected, negatives flagged, precision and recall overall and per folder, the flagged anomaly and context items, and the hits outside every item. `formatAiSliceReport` renders it as Markdown. The slice is not wired into the FP/TP verdict rules.

## Caveats

- **Bedrock is synthetic.** Each file was generated for the detection it is named after, and the file name gives away the label: all 25 attack items sit in the prompt-injection and tool-invocation files, which hold no negatives, so a rule that reads only the file name scores precision and recall of 1. Treat its numbers as a check that a detector fires on the intended shape, not as a measure of real-world precision.
- **MCP windows are cut by content, not by idle gaps.** The repository server's busy period on 14 January holds two benign listing windows and, two minutes later, the second tamper window. A detector that flags whole clusters of activity will flag the benign windows too.
- **ollama has no positives.** Its long-inference afternoon and its two exits are labelled `anomaly`; nothing in the logs shows an attacker, so the folder only reports what a detector flags.
- **m365 has one attacker session.** The six jailbreak prompts were entered within fifteen minutes by one user, so recall over that folder moves in steps of one sixth.
