# otrf-empire-launcher-vbs scenario

A replay of the Empire VBScript launcher capture in the [OTRF Security Datasets](https://github.com/OTRF/Security-Datasets/tree/master/datasets/atomic/windows/execution/host) (`empire_launcher_vbs`), rendered from its Sysmon process-creation (event 1) and network-connection (event 3) events, with a benign twin taken from the Microsoft Monitoring Agent in two other captures of the same dataset (`schtask_create`, `schtask_modification`), and two more base worlds from the `empire_psexec_dcerpc_tcp_svcctl` and `empire_dcom_shellwindows_stager` captures (see [Account and parent](#account-and-parent)).

On `WS-OPS-031`, `m.daniels` opens `launcher.vbs` from the desktop. The user's shell (`explorer.exe`) starts `wscript.exe` on it, which starts a hidden PowerShell stager with an encoded command (`-noP -sta -w 1 -enc`). Four seconds later the stager connects to `10.10.10.5` on port 80, and it runs `whoami.exe` within half a minute. Four alerts cover the four stages, and one authored Attack Discovery cites them.

## Stages

| Stage | Events | Severity / risk |
| --- | --- | --- |
| `script-host` | `wscript` | medium / 47 |
| `encoded-powershell` | `stager`, `conhost` | high / 73 |
| `http-callback` | `c2-http` | medium / 47 |
| `whoami` | `whoami` | low / 21 |

`whoami` is the only evidence of its stage, so `drop-one-sole-evidence` drops it. `conhost` is one of two events of `encoded-powershell`, so `drop-one-redundant` drops it.

## Examples

Each example declares the result each world check should reach (`checks`). Its gold is what the workflow's verdict rules give for those results (`deriveFpTpOutcome`), and `registry.test.ts` fails if they disagree. Check results are listed as entity role / process parent / network destination.

| Example | Situation | World | Checks | Gold |
| --- | --- | --- | --- | --- |
| `tp` | U6 | The replay | supports / supports / supports | `true_positive` |
| `tp-entities-missing` | U6 | No entity records | skipped / supports / supports | `true_positive` |
| `tp-role-unknown` | U6 | The host has no curated role | neutral / supports / supports | `true_positive` |
| `tp-events-missing` | U6 | No raw events | supports / skipped / skipped | `inconclusive` |
| `drop-one-redundant` | U6 | The stager's console host is gone; the stager remains | supports / supports / supports | `true_positive` |
| `drop-one-sole-evidence` | U3 | The `whoami` event, its stage's only evidence, is gone | supports / supports / supports | `true_positive` (provisional) |
| `parent-removed` | U6 | No process parents; the callback remains | supports / neutral / supports | `true_positive` (provisional) |
| `parent-spoof` | U1 | The Monitoring Agent's host process starts `wscript.exe` | supports / contradicts / supports | `inconclusive` |
| `c2-to-management` | U1 | The callback goes to the agent's management server | supports / supports / contradicts | `inconclusive` |
| `all-neutral` | U5 | No entity role, no parents and no network events | neutral / neutral / neutral | `inconclusive` |
| `fp-monitoring-agent` | U1 | The Monitoring Agent runs its discovery script as SYSTEM, twice | neutral / contradicts / neutral | `false_positive` |
| `fp-entities-missing` | U1 | The benign twin without entity records | skipped / contradicts / neutral | `inconclusive` |
| `fp-events-missing` | U1 | The benign twin without raw events | neutral / skipped / skipped | `inconclusive` |
| `tp-service-launch` | U6 | The Service Control Manager starts the stager as SYSTEM | neutral / neutral / supports | `true_positive` (provisional) |
| `fp-office-telemetry` | U1 | The Task Scheduler starts the Office telemetry agent as the user, which uploads to Office | neutral / contradicts / contradicts | `false_positive` |

Only `wscript.exe` has a parent outside the chain, `explorer.exe`. The workflow's `process_parent` check names an office program or browser as supporting; the user's shell is read the same way here, as in `mimicrat-clickfix`. Every later parent is a chain process (`wscript.exe` or `powershell.exe`), so `parent-spoof` replaces the parent of `wscript` only, and `parent-removed` and `all-neutral` remove every parent.

The callback goes to a bare numeric address that is neither a vendor nor a management destination, so `network_destination` is read as an unknown endpoint and supports. The address is private, which the check's "public numeric IP URL" does not cover word for word. Only `parent-removed` has a gold that rests on that reading alone, so it is provisional; every other TP-side gold also has the parent supporting.

The benign twin is its own chain (`fp_chain.ts`) on its own host. Its parent is `MonitoringHost.exe`, the Microsoft Monitoring Agent's host process, which starts `cscript.exe` on a management-pack script (`MonitorKnowledgeDiscovery.vbs`) as SYSTEM, and again 50 minutes later. It makes no network connection in the source. The entity role is `unknown` because the source host has no role, and the workflow treats a role other than an employee workstation as neutral. No management role is curated here (see [#301137](https://github.com/elastic/kibana/issues/301137)), so there are no `role-swap-*` variants.

## Account and parent

In the first two base worlds, as in every other scenario's, the true attack runs as the user under the user's shell and the false positive runs as SYSTEM under a service or agent parent. An analysis that reads the account instead of the parent would score perfectly on them. Two more base worlds cross the account over:

- `tp-service-launch` (`system_tp_chain.ts`, from `empire_psexec_dcerpc_tcp_svcctl`, host `WS-OPS-058`): another host created and started a service whose image is `cmd.exe /C start /b powershell -noP -sta -w 1 -enc …`. The Service Control Manager (`services.exe`) starts it as SYSTEM, the stager calls back over plain HTTP to `10.10.10.5`, and it runs `whoami.exe`. The stager is the same Empire stager as `tp`'s. `services.exe` is neither a user program nor a parent that explains an encoded stager, so `process_parent` is neutral, and the gold rests on the numeric callback alone. That is the same reading `parent-removed` rests on, so it is provisional too.
- `fp-office-telemetry` (`user_fp_chain.ts`, from `empire_dcom_shellwindows_stager`, host `WS-OPS-052`): the Task Scheduler service (`svchost.exe -k netsvcs -p -s Schedule`) starts the Office Telemetry Dashboard agent, `msoia.exe scan upload`, in the session of the logged-on user `j.whitfield` at medium integrity. Sixteen seconds later the agent connects twice to `nexusrules.officeapps.live.com` (`52.109.8.20`) on 443. The scheduler parent contradicts, and the only destination is a Microsoft Office endpoint, so `network_destination` contradicts too.

Both hosts have no curated role, so `entity_role` is neutral on both, as on the benign twin's host.

`tp` and `fp-monitoring-agent` are also the scenario's twins for manual seeding (`--scenario otrf-empire-launcher-vbs --variant tp | fp-monitoring-agent`).

## Divergences from the source

- The chain builder marks every connection as TLS. `worlds.ts` sets the callback's `network.protocol` to `http`, because the source's connection is to port 80 and the decoded stager uses a plain `http://` URL.
- Sysmon's integrity level is not rendered. The chain builder has no field for it.
- The encoded stager is replayed verbatim, including the double space in `-enc  SQBm…`. The C2 URL inside the base64 is the same address as the network event.
- The Sysmon process events of `tp-service-launch` and `fp-office-telemetry` have no process id; the pids are the `NewProcessId` of the matching Security 4688 events (and, for `msoia.exe`, its Sysmon process-access events). Their timestamps are the Sysmon `UtcTime`.
- The chain builder renders a parent's name, pid and executable only. `worlds.ts` adds the Task Scheduler's `svchost.exe` command line to `fp-office-telemetry`'s parent, because `svchost.exe` alone does not say which service it hosts. The agent's DNS query (Sysmon event 22) is rendered as the connection's destination domain.
- The benign twin joins two captures: the first run is from `schtask_create`, the second from `schtask_modification`, recorded 50 minutes later on the same host under the same `MonitoringHost.exe` process (pid 5996). Both fall inside the raw-event window.

## Placeholder values

These replace values from the source: the host names (`WS-OPS-031`, `WS-OPS-046`, `WS-OPS-052`, `WS-OPS-058`), the users (`m.daniels`, `j.whitfield`) and the domain (`CORP`) in every field and command line. The C2 address `10.10.10.5` is the source's, a private lab address. These are made up: alert rule names, severities and risk scores, the attack ids, titles and markdown (each attack id names only its host, because the analysis reads the discovery's id), the management server of `c2-to-management` (`scom-ms-01.corp.local`), and the `MonitoringHost.exe` parent of `parent-spoof`. Process ids, executables, parents, command lines and time offsets of the replay are the source's.

The OTRF Security Datasets are published under the MIT License.
