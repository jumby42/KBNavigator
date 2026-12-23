# Capacity and maintenance measurements

Run one KB Navigator process per data volume. These measurements describe two bounded synthetic workloads on one Linux x64 machine. They establish a reference for comparing changes. Maximum article count, concurrent users, storage requirements, and latency on other hosts remain unmeasured.

## Reproduce the run

Use a fresh source copy in a disposable Linux x64 environment with disk-backed temporary storage, blocked external networking, and loopback available. Include the benchmark and test helper. Exclude application data, `.env`, and the repository's `config.json` from the disposable copy so the benchmark uses application defaults. Use a disposable copy of the populated npm cache and keep host credentials and services outside the environment.

```sh
node --version  # v24.22.3
npm --version   # 11.19.1
npm ci --offline --include=dev --ignore-scripts --no-audit --no-fund
TZ=America/Denver timeout 210 node tools/measure-capacity.cjs smoke
TZ=UTC timeout 210 node tools/measure-capacity.cjs standard
```

Both profiles create a new temporary installation and drive the actual Express application over HTTP on an ephemeral loopback port. The server and HTTP driver share a process. The fixture uses bcrypt cost 4, a login limit of 50, and an admin write limit of 300 for rapid setup. It uses the default read and search limits. Owner bypass publishes fixture changes explicitly. The concurrent editors save drafts on different articles. The fixture disables automatic process restart on restore so it can verify the resulting state in the same process. Start each profile with fresh fixture data.

| Workload | Smoke | Standard |
| --- | ---: | ---: |
| Topics × questions per topic × articles per question | 1 × 2 × 4 | 3 × 4 × 8 |
| Published articles, three levels deep | 8 | 96 |
| Owner + readers + editors | 1 + 3 + 2 | 1 + 3 + 2 |
| Flags / custom roles | 2 / 2 | 2 / 2 |
| Matching articles visible to readers with zero, one, or both flags | 4 / 6 / 8 | 48 / 72 / 96 |
| Reader rounds per session / drafts saved per editor | 2 / 2 | 12 / 12 |
| PNGs published, then retained through revision history | 1 / 6.01 MiB | 4 / 12.78 MiB |

The fixture compares topic counts, guided answer choices, direct article reads, and search visibility. One reader's account override denies a flag granted by its role. Changing the role invalidates its existing session and changes search results after sign-in. Replacing restricted text before clearing the article's flag opens the current article while its restricted revisions and history-only image remain inaccessible to the unscoped reader. The unscoped Markdown ZIP contains only the expected live articles and excludes history-only images. The boundary check rejects a multipart image above 10 MiB.

## Observed results

One run per profile on December 22, 2026. The environment was WSL2 Linux x64 (kernel 6.18.58.1), Intel Core i9-9900K at 3.60 GHz, 16 logical CPUs visible, 15.58 GiB guest memory, and WSL's local Linux filesystem. Node was 24.22.3 and npm was 11.19.1.

Standard profile under concurrent load, in milliseconds. Each editor sample includes the two revision reads needed before saving its draft. Percentiles use nearest rank.

| Operation | Samples | p50 | p95 | Max |
| --- | ---: | ---: | ---: | ---: |
| List topics and visible article count | 36 | 321.1 | 348.3 | 711.4 |
| Open guided question and filter choices | 36 | 156.6 | 254.9 | 265.1 |
| Open article or return missing for denied scope | 36 | 52.0 | 76.3 | 77.8 |
| Search a term matching all articles before filtering | 36 | 226.2 | 604.9 | 711.7 |
| Save editor draft through the revision-aware API | 24 | 457.7 | 1093.9 | 1095.7 |

The standard mixed phase took 9.40 s wall time and 8.18 s of process CPU. Index rebuild plus status read took 44.4 ms. Staging the 6.01 MiB PNG took 212.2 ms, publishing with an image took 80.1 ms median across four saves, and reading back the largest PNG took 30.1 ms. The reader-scoped export took 106.1 ms for a 14,173-byte ZIP. Role change with session invalidation, sign-in and access checks took 424.1 ms. Article scope change and history checks took 241.1 ms. The latter timings each represent a single workflow.

| Measurement | Smoke | Standard |
| --- | ---: | ---: |
| Backup completion, including polling and active-work checks | 0.63 s | 1.02 s |
| Restore completion, including safety backup | 0.79 s | 1.32 s |
| Verified backup ZIP | 6.03 MiB | 12.88 MiB |
| Data before / sampled peak during backup | 9.12 / 21.67 MiB | 18.08 / 45.56 MiB |
| Data before / sampled peak during restore | 15.21 / 40.11 MiB | 30.96 / 85.02 MiB |
| Data after restore verification | 21.77 MiB | 43.85 MiB |
| Process RSS high-water mark | 251.8 MiB | 437.2 MiB |

CPU and RSS include the in-process client, application, and native worker activity. RSS is cumulative within each run. Disk figures sum logical file sizes under the fixture data directory, sampled at approximately 50 ms intervals plus phase endpoints. Short-lived peaks, allocated blocks, filesystem caches, and external storage usage may differ.

## Maintenance and operating limits

- During a real backup, a second backup request was rejected and a reader could still search after the capture fence released. Cleanup left the active workspace and 35 seeded interrupted workspaces alone. After the job finished, two cleanup passes removed 32 and then 3 workspaces. The standard passes took 10.6 ms total. The focused cleanup test also passed with a transient filesystem failure and a later retry.
- During restore, ordinary requests returned HTTP 503 with an in-progress message. Completion retained a safety snapshot, invalidated old sessions, and removed changes made after the backup. A fresh authorized session could read a history-only image after the Owner restored the required restriction and republished that revision. Treat restore as a maintenance window and verify readiness, sign-in, and content before reopening access.
- The daily 02:00 schedule reported December 23 at 09:00 UTC under America/Denver and 02:00 UTC under UTC. Disabling the schedule stopped the scheduler. The existing due-schedule test advanced the due time and verified that the scheduler created a downloadable archive. These checks cover the sampled dates and scheduler path. DST transitions, host downtime, and extended retention churn were outside the run.
- The default archive limit is 500 MiB compressed and up to four times the configured limit unpacked. Leave space for retained ZIPs, workspace and verification files, and the safety snapshot. Use Backup Manager to check completion and review retention. Keep a verified copy in separate protected storage. The measured disk peaks apply to these fixtures and are sampled lower bounds for their runs.
- The default per-image ceiling is 10 MiB and the decoder also limits input to 16 megapixels. The scoped Markdown export has separate guards of 64 MiB, 5,000 entries, and a 30-second preparation timeout. These configured guardrails are distinct from measured capacity. The benchmark directly checked oversized image rejection. Archive and export boundaries, image-decoder saturation, large histories, and storage exhaustion were outside the measured workloads.
- For installations with higher expected concurrency, more images, or longer version histories, test a synthetic equivalent on comparable storage and hardware. Include a maintenance window and verify storage headroom before relying on larger archives. This run did not establish long-running memory stability or behavior on Windows, NAS-backed storage, or multiple processes.
