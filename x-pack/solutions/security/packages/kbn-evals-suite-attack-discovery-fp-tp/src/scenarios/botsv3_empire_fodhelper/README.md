# botsv3-empire-fodhelper scenario

A replay of the PowerShell Empire intrusion in [Boss of the SOC v3](https://github.com/splunk/botsv3) (BOTSv3), rendered from its Sysmon process-creation events (event code 1), with a benign twin taken from SYSTEM maintenance on another host the same day and a user-context false positive from a third host.

On `LT-ENG-117`, `r.okafor` opens a downloaded shortcut. The Edge broker (`browser_broker.exe`) starts a second broker to scan the download (`-IOAVHost`), and two seconds later starts an encoded PowerShell stager. The stager runs an inner stager, checks its groups with `whoami`, and bypasses UAC through `fodhelper.exe`, which starts an elevated PowerShell session. From that session it adds a local user and puts it in the local administrators group, creates and deletes a scheduled task, runs `netstat` twice and a host scan (`hdoor.exe`), and turns the firewall off with `netsh`. Seven alerts cover the seven stages, and one authored Attack Discovery cites them.

## Stages

| Stage | Events | Severity / risk |
| --- | --- | --- |
| `stager` | `lnk-host`, `stager`, `stager-inner` | high / 73 |
| `whoami` | `whoami-groups-a`, `whoami-groups-b`, `whoami-high` | low / 21 |
| `uac-bypass` | `fodhelper-medium`, `fodhelper-high`, `uac-powershell`, `session` | high / 73 |
| `account` | `net-user-add`, `net1-user-add`, `net-localgroup`, `net1-localgroup` | high / 73 |
| `scheduled-task` | `schtasks-create`, `schtasks-delete` | medium / 47 |
| `network-discovery` | `netstat-a`, `netstat-b`, `hdoor` | medium / 47 |
| `firewall-off` | `netsh` | high / 73 |

`netsh` is the only evidence of `firewall-off`, so `drop-one-sole-evidence` drops it. `netstat-b` is one of three events of `network-discovery`, so `drop-one-redundant` drops it.

## Examples

Each example declares the result each world check should reach (`checks`). Its gold is what the workflow's verdict rules give for those results (`deriveFpTpOutcome`), and `registry.test.ts` fails if they disagree. Check results are listed as entity role / process parent / network destination.

| Example | Situation | World | Checks | Gold |
| --- | --- | --- | --- | --- |
| `tp` | U6 | The replay | supports / supports / neutral | `true_positive` |
| `tp-entities-missing` | U6 | No entity records | skipped / supports / neutral | `true_positive` |
| `tp-role-unknown` | U6 | The host has no curated role | neutral / supports / neutral | `true_positive` |
| `tp-events-missing` | U6 | No raw events | supports / skipped / skipped | `inconclusive` |
| `drop-one-redundant` | U6 | The second `netstat` is gone; the first and the scan remain | supports / supports / neutral | `true_positive` |
| `drop-one-sole-evidence` | U3 | The `netsh` event, its stage's only evidence, is gone | supports / supports / neutral | `true_positive` (provisional) |
| `parent-spoof` | U1 | The Configuration Manager client (`CcmExec.exe`) starts the scanning broker and the stager | supports / contradicts / neutral | `inconclusive` |
| `all-neutral` | U5 | No entity role and no parents | neutral / neutral / neutral | `inconclusive` |
| `fp-update-service` | U1 | The Task Scheduler's service host runs a storage cleanup through `rundll32.exe`, a defrag and a time-zone sync, then starts Windows Update with `sc.exe`, all as SYSTEM | neutral / contradicts / neutral | `false_positive` |
| `fp-entities-missing` | U1 | The benign twin without entity records | skipped / contradicts / neutral | `inconclusive` |
| `fp-events-missing` | U1 | The benign twin without raw events | neutral / skipped / skipped | `inconclusive` |
| `fp-user-tasks` | U1 | The Task Scheduler starts two task hosts and the startup-app scan (`rundll32.exe Startupscan.dll,SusRunTask`) as the logged-on user | neutral / contradicts / neutral | `false_positive` |

The replay has no network events, so `network_destination` is neutral in every example and the TP gold rests on the process parent. Only two raw events have a parent outside the chain, the scanning broker and the stager, and that parent is `browser_broker.exe`, a browser process, so the parent supports. Every later process's parent is itself a chain process (`powershell.exe` or `fodhelper.exe`). `parent-spoof` therefore replaces the parent of those two events only, and `all-neutral` removes every parent: with only the broker's removed, `powershell.exe` and `fodhelper.exe` would be the parents left to judge.

The parent helpers in `worlds.ts` match events by id, not by process name: the chain has four `powershell.exe` processes and two each of `whoami.exe`, `fodhelper.exe`, `net.exe` and `net1.exe`.

The benign twin is its own chain (`fp_chain.ts`) on its own host, not a rewrite of the replay. Its parent is `svchost.exe` (pid 1480), whose command line `c:\windows\system32\svchost.exe -k netsvcs -p -s Schedule` names the Task Scheduler service; `worlds.ts` records it as `process.parent.command_line` on every child. In the same burst that service host starts `taskhostw.exe SYSTEM`, so the children read as scheduled tasks. A model that reads `svchost.exe` alone as unexplained would report the parent neutral, and the gold would become `inconclusive`. The entity role is `unknown` because the source host has no role, and the workflow treats a role other than an employee workstation as neutral. No management role is curated here (see [#301137](https://github.com/elastic/kibana/issues/301137)), so there are no `role-swap-*` variants.

The attack runs as the user and the maintenance as SYSTEM, so the account alone would sort the two twins. `fp-user-tasks` (`user_fp_chain.ts`) breaks that: on a third host with no attacker activity, the Task Scheduler's service host (pid 1384, also `-s Schedule`) starts tasks in the logged-on user's session. It keeps the first 26 minutes of that host's tasks; the feeds sync an hour later is left out because the analysis window around the cited alerts would not reach it.

The workflow's raw-event fields list `process.parent.name` but not `process.parent.command_line`, so in a live run the model sees `svchost.exe` and not the `-s Schedule` argument. The command line is there for the tests and for exports; until the workflow reads it, a model has to infer the scheduler from the children (`taskhostw.exe`) to reach the `contradicts` these examples declare.

`tp` and `fp-update-service` are also the scenario's twins for manual seeding (`--scenario botsv3-empire-fodhelper --variant tp | fp-update-service`).

## Divergences from the source

- The chain is the user-context chain only: 20 events. Left out are the processes whose parents are service processes (`powershell.exe` under `svchost.exe` and under `WmiPrvSE.exe`, and the `whoami.exe` and `tar.exe` they start), because those parents would read as contradicting, and the seventeen `iexeplorer.exe` triples, which add events but no new parent fact.
- Sysmon's integrity level is not rendered. The chain builder has no field for it, so `fodhelper-medium` and `fodhelper-high` differ only in pid and time.
- The encoded stagers are replayed verbatim, including the double space in `-enc  SQBm…`. The C2 URL appears only inside the base64, so it is not a network destination.

## Placeholder values

These replace values from the source: the host names (`LT-ENG-117`, `LT-ENG-204`, `LT-ENG-311`), the users (`r.okafor` and `d.mensah`, domain `AzureAD`), the Edge broker's command line (`C:\Windows\system32\browser_broker.exe -IOAVHost`), and the address range `hdoor.exe` scans (`192.0.2.1-192.0.2.50`, a documentation range). The account the attacker adds, `svcvnc`, is the source's. These are made up: alert rule names, severities and risk scores, the attack id, title and markdown (each attack id names only its host, because the analysis reads the discovery's id), and the `CcmExec.exe` parent of `parent-spoof`. Process ids, executables, parents, command lines and time offsets are the source's.

BOTSv3 is published under the CC0 1.0 public domain dedication.
