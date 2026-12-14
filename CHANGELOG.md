# Changelog

## [0.11.0](https://github.com/sean-reid/randomify/compare/v0.10.0...v0.11.0) (2026-12-14)


### Features

* **ci:** roll each release's image out to the jobs ([#202](https://github.com/sean-reid/randomify/issues/202)) ([1be65c1](https://github.com/sean-reid/randomify/commit/1be65c17470389b383bcb1f9fb5a60491f37a750))
* **ci:** run the staging load on each release's image before production ([#206](https://github.com/sean-reid/randomify/issues/206)) ([d574725](https://github.com/sean-reid/randomify/commit/d5747254e1dbc53941e979547300c35335b0e52e))


### Bug Fixes

* **infra:** let the migrate tasks pull the GuardDuty agent ([#201](https://github.com/sean-reid/randomify/issues/201)) ([35d6623](https://github.com/sean-reid/randomify/commit/35d6623a3938efa8a52da09201b7432c977bf95d))

## [0.10.0](https://github.com/sean-reid/randomify/compare/v0.9.0...v0.10.0) (2026-12-14)


### Features

* **ci:** run the schema migration as an ECS task in each deploy ([#194](https://github.com/sean-reid/randomify/issues/194)) ([0a10a2c](https://github.com/sean-reid/randomify/commit/0a10a2c20cfbf9ce422369620e04e128c5e18428))
* **infra:** chain resolve, weights and thumbs after the Sunday refresh ([#196](https://github.com/sean-reid/randomify/issues/196)) ([18a0f63](https://github.com/sean-reid/randomify/commit/18a0f6380b2d28471c1c561ecc1913766826a16b))


### Bug Fixes

* **infra:** make out-of-memory kills exit non-zero ([#193](https://github.com/sean-reid/randomify/issues/193)) ([4a5ea9c](https://github.com/sean-reid/randomify/commit/4a5ea9c0b153a8b649bfa390bc4448977dfeaf4b))
* **infra:** run resolve, weights and thumbs once a day, in order ([#191](https://github.com/sean-reid/randomify/issues/191)) ([1670bae](https://github.com/sean-reid/randomify/commit/1670bae97c2658310018525103f9abbba9acad36))

## [0.9.0](https://github.com/sean-reid/randomify/compare/v0.8.0...v0.9.0) (2026-12-13)


### Features

* **pipeline:** cache extracted dump tables in S3 and extract while downloading ([#182](https://github.com/sean-reid/randomify/issues/182)) ([565cddd](https://github.com/sean-reid/randomify/commit/565cddde8a208214a2f05ff19792408e08fc2b9c))
* **pipeline:** extract the MusicBrainz dump in Node and run refresh as a job ([#174](https://github.com/sean-reid/randomify/issues/174)) ([f17c148](https://github.com/sean-reid/randomify/commit/f17c1485b35d5970aa23bf5ef2ae9fb2323ec39a))
* **pipeline:** log refresh progress and turn on Container Insights ([#181](https://github.com/sean-reid/randomify/issues/181)) ([801f5d9](https://github.com/sean-reid/randomify/commit/801f5d91b53cff63bf0310e40d223b354d59b7df))
* **pipeline:** run the dev and staging load as one job, each step as its own role ([#175](https://github.com/sean-reid/randomify/issues/175)) ([4db2794](https://github.com/sean-reid/randomify/commit/4db2794e7aca78fedfc19046f3adfe060b059643))


### Bug Fixes

* **infra:** give the refresh and load tasks 120 GB of scratch ([#185](https://github.com/sean-reid/randomify/issues/185)) ([b203e93](https://github.com/sean-reid/randomify/commit/b203e93b7bdb1a985cce0b6d70b5abc9aba0a4cd))
* **infra:** leave GuardDuty's routes and rotated parameters alone ([#179](https://github.com/sean-reid/randomify/issues/179)) ([798e2cd](https://github.com/sean-reid/randomify/commit/798e2cd976ddf1e8bac06aa0c6ad5092e754968b))
* **infra:** size the load and refresh tasks from measured runs ([#186](https://github.com/sean-reid/randomify/issues/186)) ([d15a3da](https://github.com/sean-reid/randomify/commit/d15a3da2d28f6c6a74cf045f6b805f670fc85b62))
* **pipeline:** declare the scratch and tmp volumes so Fargate keeps their owners ([#178](https://github.com/sean-reid/randomify/issues/178)) ([8aeb51e](https://github.com/sean-reid/randomify/commit/8aeb51ed5e9beea74c822b79e4b248d38351ed0c))
* **pipeline:** give DuckDB an explicit memory limit from the task size ([#183](https://github.com/sean-reid/randomify/issues/183)) ([d41ef4a](https://github.com/sean-reid/randomify/commit/d41ef4a502ddfd8eb859352f231dc9137dd27a97))
* **pipeline:** keep the rebuild's DuckDB tables in a scratch file ([#187](https://github.com/sean-reid/randomify/issues/187)) ([d44e4a9](https://github.com/sean-reid/randomify/commit/d44e4a90c0be817d042939800a457242decd055a))
* **pipeline:** rank releases and links only for ISRC recordings ([#188](https://github.com/sean-reid/randomify/issues/188)) ([f240741](https://github.com/sean-reid/randomify/commit/f240741d8b423fcb1d6066732926c99af48bd3d4))
* **pipeline:** set role passwords through the Neon API ([#177](https://github.com/sean-reid/randomify/issues/177)) ([72485d4](https://github.com/sean-reid/randomify/commit/72485d4aad80f680b77eccfa69501035ea1dd93a))
* **pipeline:** spill DuckDB to the refresh scratch directory ([#180](https://github.com/sean-reid/randomify/issues/180)) ([189197d](https://github.com/sean-reid/randomify/commit/189197dcd4bdc93c866c136a56db938f41e88db4))

## [0.8.0](https://github.com/sean-reid/randomify/compare/v0.7.3...v0.8.0) (2026-12-12)


### Features

* **infra:** add the OpenTofu foundation for the Fargate jobs ([#162](https://github.com/sean-reid/randomify/issues/162)) ([dbf1397](https://github.com/sean-reid/randomify/commit/dbf139756cf6644b2a43617eb439226211d2b812))
* **infra:** alert on root sign-ins and IAM changes ([#166](https://github.com/sean-reid/randomify/issues/166)) ([b2f9982](https://github.com/sean-reid/randomify/commit/b2f9982ac83c746d45d1746de59606dbfe8e526c))
* **infra:** schedule the pipeline jobs on Fargate with alerts ([#164](https://github.com/sean-reid/randomify/issues/164)) ([58a6c1d](https://github.com/sean-reid/randomify/commit/58a6c1d6997f5d7e4bb28f00d5ea39b235878780))
* **pipeline:** apply schema changes through a migrate command ([#159](https://github.com/sean-reid/randomify/issues/159)) ([e9a4335](https://github.com/sean-reid/randomify/commit/e9a4335e64342913fc3e11d09c5c2ded64c5db58))
* **pipeline:** give each job its own least-privilege database role ([#165](https://github.com/sean-reid/randomify/issues/165)) ([63f9e6f](https://github.com/sean-reid/randomify/commit/63f9e6f1ddf8d7b5c4f2811f63329a4b1a63210c))
* **pipeline:** give the API its own read-only database role ([#171](https://github.com/sean-reid/randomify/issues/171)) ([9d32836](https://github.com/sean-reid/randomify/commit/9d32836d912932f73615bcceeac3c05d22df7c1e))
* **pipeline:** hold a Postgres advisory lock for each scheduled job ([#155](https://github.com/sean-reid/randomify/issues/155)) ([c5eded2](https://github.com/sean-reid/randomify/commit/c5eded28f08aea8a803e93a665a123b27de332f3))
* **pipeline:** run jobs through a Node entrypoint ([#163](https://github.com/sean-reid/randomify/issues/163)) ([e124655](https://github.com/sean-reid/randomify/commit/e12465507ff47c4d8c2cfd016fb9416dd6ed886d))
* **pipeline:** verify the MusicBrainz dump's signature and checksums ([#157](https://github.com/sean-reid/randomify/issues/157)) ([980eda1](https://github.com/sean-reid/randomify/commit/980eda1f86f884ab4ecaffc48f1d3c0a9f0d12a0))


### Bug Fixes

* **infra:** repair the two resources the first jobs apply rejected ([#169](https://github.com/sean-reid/randomify/issues/169)) ([388b34a](https://github.com/sean-reid/randomify/commit/388b34a7bb4be582fc6749d5198dd54ee08dfb47))
* **infra:** write the container defaults ECS fills in ([#170](https://github.com/sean-reid/randomify/issues/170)) ([b5f8d9d](https://github.com/sean-reid/randomify/commit/b5f8d9d81ff10c91c1489a3b6459221ab255626a))
* **pipeline:** fail fast and recover when the corpus connection drops ([#152](https://github.com/sean-reid/randomify/issues/152)) ([c92085f](https://github.com/sean-reid/randomify/commit/c92085f2b2e5fca82b6aac45b90c9cfe59c10034))
* **pipeline:** stop reading upstream bodies past their size cap ([#156](https://github.com/sean-reid/randomify/issues/156)) ([ee82df3](https://github.com/sean-reid/randomify/commit/ee82df3215a7a5fe4fbfba9e844881211340f3b1))
* **web:** turn off the workers.dev and preview URLs ([#172](https://github.com/sean-reid/randomify/issues/172)) ([dfa7c63](https://github.com/sean-reid/randomify/commit/dfa7c63860f2ac4c00331d8db6f0682863bf19f8))

## [0.7.3](https://github.com/sean-reid/randomify/compare/v0.7.2...v0.7.3) (2026-12-09)


### Bug Fixes

* **pipeline:** build the weight index inside Postgres ([#145](https://github.com/sean-reid/randomify/issues/145)) ([a59e60f](https://github.com/sean-reid/randomify/commit/a59e60fe062ef690ce5b942b741b683b6ce58e8a))
* **scripts:** give the weight rebuild a 12GB heap ([#143](https://github.com/sean-reid/randomify/issues/143)) ([9c76b76](https://github.com/sean-reid/randomify/commit/9c76b7641044e12872bf6c78223a0d679a6a5693))
* surface preview outages and undelivered alerts ([#149](https://github.com/sean-reid/randomify/issues/149)) ([e471c78](https://github.com/sean-reid/randomify/commit/e471c78e2663b8960978808741f3e15b101144f5))


### Performance Improvements

* **pipeline:** skip the weight index when resolving the backlog ([#146](https://github.com/sean-reid/randomify/issues/146)) ([c868655](https://github.com/sean-reid/randomify/commit/c868655515d0c552243fb14792753773f80b0af2))

## [0.7.2](https://github.com/sean-reid/randomify/compare/v0.7.1...v0.7.2) (2026-12-07)


### Bug Fixes

* **scripts:** build the shared package before the pipeline ([#136](https://github.com/sean-reid/randomify/issues/136)) ([17c20c2](https://github.com/sean-reid/randomify/commit/17c20c2aed287c2f95ebfcec06d963a4cc58b47f))

## [0.7.1](https://github.com/sean-reid/randomify/compare/v0.7.0...v0.7.1) (2026-12-07)


### Bug Fixes

* **scripts:** put mise-managed node and pnpm on the launchd PATH ([#133](https://github.com/sean-reid/randomify/issues/133)) ([1bee275](https://github.com/sean-reid/randomify/commit/1bee2755422763ddcbb4c5759ef06e07ce693314))
* **web:** retry a failed spin request before showing an error ([#134](https://github.com/sean-reid/randomify/issues/134)) ([c75ac4f](https://github.com/sean-reid/randomify/commit/c75ac4f09e4b42270849bd21d8e650cfdebc8744))

## [0.7.0](https://github.com/sean-reid/randomify/compare/v0.6.2...v0.7.0) (2026-11-06)


### Features

* **pipeline:** store a tiny cover thumbnail per recording ([#123](https://github.com/sean-reid/randomify/issues/123)) ([b07bf2d](https://github.com/sean-reid/randomify/commit/b07bf2d8cb5b8da551d5e34c79f797038a559565))
* show a blurred cover placeholder until the cover loads ([#125](https://github.com/sean-reid/randomify/issues/125)) ([9ba48bb](https://github.com/sean-reid/randomify/commit/9ba48bbf1ddd4d9413ae817e6b5b4ebe5efff944))


### Performance Improvements

* show the first song before its cover loads ([#122](https://github.com/sean-reid/randomify/issues/122)) ([7327879](https://github.com/sean-reid/randomify/commit/7327879a466731102d93020303bce3f997a4b1f0))

## [0.6.2](https://github.com/sean-reid/randomify/compare/v0.6.1...v0.6.2) (2026-09-28)


### Bug Fixes

* **pipeline:** keep the weight rebuild off live-table DDL ([#117](https://github.com/sean-reid/randomify/issues/117)) ([a4d30c2](https://github.com/sean-reid/randomify/commit/a4d30c29bfe647b1f78d6a48e37d3d8f89d5255f))
* **pipeline:** rebuild weights without locking readers out ([#116](https://github.com/sean-reid/randomify/issues/116)) ([c5d50d8](https://github.com/sean-reid/randomify/commit/c5d50d8f77aeac1b863ed920c45f749c5ac39f5f))
* **scripts:** derive launchd job paths from the checkout ([#114](https://github.com/sean-reid/randomify/issues/114)) ([18287a6](https://github.com/sean-reid/randomify/commit/18287a6092ad76a172952d9891113768256af6bd))

## [0.6.1](https://github.com/sean-reid/randomify/compare/v0.6.0...v0.6.1) (2026-09-28)


### Bug Fixes

* **pipeline:** raise heap for the weekly refresh (OOM) ([#92](https://github.com/sean-reid/randomify/issues/92)) ([300fe9d](https://github.com/sean-reid/randomify/commit/300fe9def50568a9e548de629007c8c72af81dec))


### Performance Improvements

* **api:** skip the health DB ping while the Neon compute is idle ([#108](https://github.com/sean-reid/randomify/issues/108)) ([a29b878](https://github.com/sean-reid/randomify/commit/a29b878b7a6420752a221b5f2ba4a1a23cd378e4))
* **pipeline:** decouple resolve drain from Neon compute ([#96](https://github.com/sean-reid/randomify/issues/96)) ([3e002dd](https://github.com/sean-reid/randomify/commit/3e002ddb4ecf5661342e6d4983f85caaba1b1cc5))

## [0.6.0](https://github.com/sean-reid/randomify/compare/v0.5.0...v0.6.0) (2026-07-05)


### Features

* **api:** /facets endpoint with dynamic drill-down ([#85](https://github.com/sean-reid/randomify/issues/85)) ([ace42b5](https://github.com/sean-reid/randomify/commit/ace42b5fe73526692d3ad2f867b5991fa4cb2472))
* **api:** filter-aware artist typeahead ([#86](https://github.com/sean-reid/randomify/issues/86)) ([23a5e4d](https://github.com/sean-reid/randomify/commit/23a5e4d3f35c61f9fd053a8d88335411f05abf30))
* **api:** strict filtered spin over the sampling index ([#84](https://github.com/sean-reid/randomify/issues/84)) ([2a66190](https://github.com/sean-reid/randomify/commit/2a66190203271df046287c3280f7b5136d300ed7))
* **pipeline:** recording-level sampling index for strict filters ([#82](https://github.com/sean-reid/randomify/issues/82)) ([3008d61](https://github.com/sean-reid/randomify/commit/3008d618a80c2d94f9a6b17809b4c81f46131e27))
* **shared:** filter types and query-string codec ([#83](https://github.com/sean-reid/randomify/issues/83)) ([b7de535](https://github.com/sean-reid/randomify/commit/b7de535e1be718f428dcec0826db1616a905e87e))
* **web:** filter bar for genre, decade, country, language, artist ([#88](https://github.com/sean-reid/randomify/issues/88)) ([736cd1b](https://github.com/sean-reid/randomify/commit/736cd1b5778b650121ccc6ddde89b3a65ef3f960))
* **web:** thread filters through the spin flow and URL ([#87](https://github.com/sean-reid/randomify/issues/87)) ([44701f6](https://github.com/sean-reid/randomify/commit/44701f666da0fb9a631c0530f860a3b313d64e65))


### Bug Fixes

* **api:** harden and de-duplicate the filter path (audit) ([#89](https://github.com/sean-reid/randomify/issues/89)) ([b6523ad](https://github.com/sean-reid/randomify/commit/b6523adf22592e24f73387cf247c9a9b292ee31b))
* **web:** filter UX and accessibility fixes (audit) ([#90](https://github.com/sean-reid/randomify/issues/90)) ([81b6094](https://github.com/sean-reid/randomify/commit/81b60945439b859c4261fb577b7e89dce90709ae))

## [0.5.0](https://github.com/sean-reid/randomify/compare/v0.4.0...v0.5.0) (2026-07-02)


### Features

* **web:** add Cloudflare Web Analytics beacon ([#80](https://github.com/sean-reid/randomify/issues/80)) ([9988e49](https://github.com/sean-reid/randomify/commit/9988e49aafa02465a3549fc19e4a09d57319dc3c))

## [0.4.0](https://github.com/sean-reid/randomify/compare/v0.3.0...v0.4.0) (2026-07-02)


### Features

* **web:** point web app at the randomify.net API ([#77](https://github.com/sean-reid/randomify/issues/77)) ([49d6b37](https://github.com/sean-reid/randomify/commit/49d6b37140eb668ad1fafc834de6e53ada4b2aa7))

## [0.3.0](https://github.com/sean-reid/randomify/compare/v0.2.0...v0.3.0) (2026-07-01)


### Features

* **api:** coalesced ntfy alerts on failure modes ([#74](https://github.com/sean-reid/randomify/issues/74)) ([671cfb5](https://github.com/sean-reid/randomify/commit/671cfb57c41e95221db90ca09b2e6b61cbee3316))
* **api:** emit per-request telemetry to Analytics Engine ([#73](https://github.com/sean-reid/randomify/issues/73)) ([6ed2759](https://github.com/sean-reid/randomify/commit/6ed2759bd2b4b959c66f67dd01d011c34ebe5ba8))
* **links:** only surface trustworthy streaming links ([#70](https://github.com/sean-reid/randomify/issues/70)) ([cf5fd0d](https://github.com/sean-reid/randomify/commit/cf5fd0d9633db7f79fe27df892f44e11bf5bfa42))
* **web:** add title, OG/Twitter meta, icons, manifest, robots ([#71](https://github.com/sean-reid/randomify/issues/71)) ([0c36080](https://github.com/sean-reid/randomify/commit/0c36080d0f7e53541b3e85e0003d4c336a05acec))


### Bug Fixes

* **api:** classify preview lookup outcomes instead of collapsing to null ([#72](https://github.com/sean-reid/randomify/issues/72)) ([d4ecfc1](https://github.com/sean-reid/randomify/commit/d4ecfc17de2b676a8489380d98bd226b83c0eb20))
* **cron:** launchd nvm PATH + cron-status detection ([#65](https://github.com/sean-reid/randomify/issues/65)) ([e6c3c32](https://github.com/sean-reid/randomify/commit/e6c3c32f8a36778e5519916f9afa284bfc50605b))

## [0.2.0](https://github.com/sean-reid/randomify/compare/v0.1.0...v0.2.0) (2026-06-30)


### Features

* **api:** deep /health check that verifies the corpus is reachable ([#46](https://github.com/sean-reid/randomify/issues/46)) ([81906e7](https://github.com/sean-reid/randomify/commit/81906e74db397dd33fc9afb55839f4fd59624292))
* **api:** mint Deezer previews on demand via a /preview proxy ([#40](https://github.com/sean-reid/randomify/issues/40)) ([2169206](https://github.com/sean-reid/randomify/commit/216920681a01279daa70c400c85dc6e1fbbf786c))
* branch-per-environment CD, release-please, explicit API base ([#17](https://github.com/sean-reid/randomify/issues/17)) ([9eab663](https://github.com/sean-reid/randomify/commit/9eab6634a76a60b66833b00c32159c033c6b7506))
* **cron:** install tooling, staging plist, and local run records ([#61](https://github.com/sean-reid/randomify/issues/61)) ([b144330](https://github.com/sean-reid/randomify/commit/b1443308b22c1f0a83d1b57bcc85a3f53fc0b3b1))
* in-app preview player ([#38](https://github.com/sean-reid/randomify/issues/38)) ([e442789](https://github.com/sean-reid/randomify/commit/e442789a2b4129bf2db060883cc6a55c2934c190))
* MusicBrainz core-dump extraction + local catalog load ([#22](https://github.com/sean-reid/randomify/issues/22)) ([39c4413](https://github.com/sean-reid/randomify/commit/39c44130b12850e00d92ddd8ddbd13c152fbe1fa))
* persistent Postgres resolution cache ([#21](https://github.com/sean-reid/randomify/issues/21)) ([603f274](https://github.com/sean-reid/randomify/commit/603f274f59beaef3c1b0985c4eac55414c619a1d))
* **pipeline:** cron jobs for incremental load with health monitoring ([#37](https://github.com/sean-reid/randomify/issues/37)) ([ffeabeb](https://github.com/sean-reid/randomify/commit/ffeabeb9815dba92eae099b2b7ff8a9f5942177c))
* **pipeline:** exact streaming links from MusicBrainz URL relationships ([#49](https://github.com/sean-reid/randomify/issues/49)) ([1182ef8](https://github.com/sean-reid/randomify/commit/1182ef8affd02a7c9439f5f7703a9b79ff0f0969))
* **pipeline:** extract genres and canonical year from the derived dump ([#43](https://github.com/sean-reid/randomify/issues/43)) ([55a9a2b](https://github.com/sean-reid/randomify/commit/55a9a2bba4e1d599c239952fcfea1377476fadd5))
* **pipeline:** incremental resolve-from-backlog + corpus upsert ([#35](https://github.com/sean-reid/randomify/issues/35)) ([d6c1a44](https://github.com/sean-reid/randomify/commit/d6c1a4406dfc00a83439390e05bb00083fcda15f))
* **pipeline:** rate-limit resolver HTTP and batch the resolution cache ([#33](https://github.com/sean-reid/randomify/issues/33)) ([f4c0a84](https://github.com/sean-reid/randomify/commit/f4c0a843dd3e681b59c72f5cdbd99289249aae93))
* **pipeline:** recording backlog data layer ([#34](https://github.com/sean-reid/randomify/issues/34)) ([3ed54df](https://github.com/sean-reid/randomify/commit/3ed54df1ecedaceec9b31382312f15c82785c3c6))
* **pipeline:** weight-rebuild job ([#36](https://github.com/sean-reid/randomify/issues/36)) ([a4c51f2](https://github.com/sean-reid/randomify/commit/a4c51f23968789ada71fa9e7b9dc49d75949f517))
* player polish — reliable autoplay, fades, cover sync, Deezer-only corpus ([#39](https://github.com/sean-reid/randomify/issues/39)) ([6396a5d](https://github.com/sean-reid/randomify/commit/6396a5d720fdb5f0a70d4547edf4713604e0de68))
* **web:** more distinct vinyl-and-play favicon ([#31](https://github.com/sean-reid/randomify/issues/31)) ([1ecb0a8](https://github.com/sean-reid/randomify/commit/1ecb0a82ab5d4b2793d06a361d45cabdee7ba5d1))


### Bug Fixes

* add wrangler to the web package for Pages deploys ([#19](https://github.com/sean-reid/randomify/issues/19)) ([4a74102](https://github.com/sean-reid/randomify/commit/4a741028cc8e22cb3d80ee285e49127eeaa42288))
* **api:** audit fixes - reuse DB connection, clamp walk, harden /preview ([#51](https://github.com/sean-reid/randomify/issues/51)) ([fd2b6e1](https://github.com/sean-reid/randomify/commit/fd2b6e19c4bdb0a875daad5706e156f32bee3e49))
* **api:** pass spin array params as split strings, not bound arrays ([#56](https://github.com/sean-reid/randomify/issues/56)) ([456a6d8](https://github.com/sean-reid/randomify/commit/456a6d8b89da51fec7aa7562d05731962ffb31c7))
* **api:** revert per-request DB connection (Workers can't reuse I/O cross-request) ([#52](https://github.com/sean-reid/randomify/issues/52)) ([0d37093](https://github.com/sean-reid/randomify/commit/0d37093d854d5451401575bb30786c1b4deb7fe7))
* genres from core dump + playable-only (Deezer preview required) ([#47](https://github.com/sean-reid/randomify/issues/47)) ([a9f31f5](https://github.com/sean-reid/randomify/commit/a9f31f5c9de8c7b7e5575bc8e352a7c20e512a49))
* harden pipeline + cron scripts, drop dead scheduled-pipeline path ([#53](https://github.com/sean-reid/randomify/issues/53)) ([e838245](https://github.com/sean-reid/randomify/commit/e8382453b7cc38795cda287d9c14f56b7d75c515))
* hide the space-key hint on touch devices ([#23](https://github.com/sean-reid/randomify/issues/23)) ([ec1cf6c](https://github.com/sean-reid/randomify/commit/ec1cf6c36f4f255d23797a2e549b35b2ee216531))
* **pipeline:** balance the backlog across eras, not just recency ([#62](https://github.com/sean-reid/randomify/issues/62)) ([aa52afb](https://github.com/sean-reid/randomify/commit/aa52afbdd24c9d1e21fd94619ec02b64e7e1a2b0))
* **pipeline:** correct MB columns, tolerate missing tables, add extract limit ([#32](https://github.com/sean-reid/randomify/issues/32)) ([11578c8](https://github.com/sean-reid/randomify/commit/11578c87060bd31a201b8bad69260ce21725f01a))
* **pipeline:** drop stray NUL byte in the resolution-cache key ([#58](https://github.com/sean-reid/randomify/issues/58)) ([5007e81](https://github.com/sean-reid/randomify/commit/5007e816af2c1c0629e0b091e3b71769147ab930))
* sanity-check ISRC matches to reject wrong songs ([#20](https://github.com/sean-reid/randomify/issues/20)) ([a48a72f](https://github.com/sean-reid/randomify/commit/a48a72fcfbb2909a42405e81e3b6588fcf20c32f))
* **scripts:** portable mkdir lock so cron jobs run on macOS ([#44](https://github.com/sean-reid/randomify/issues/44)) ([d094974](https://github.com/sean-reid/randomify/commit/d094974c4df00a595d9152c6ca9d2cdd29280aa2))
* **web:** audit fixes - a11y, fade-timer leak, error-state, swipe, robustness ([#50](https://github.com/sean-reid/randomify/issues/50)) ([e8196b9](https://github.com/sean-reid/randomify/commit/e8196b9b0124f67eecef08c767291d529afb9d22))
* **web:** center the prev/next controls with SVG chevron icons ([#45](https://github.com/sean-reid/randomify/issues/45)) ([d368918](https://github.com/sean-reid/randomify/commit/d368918eba51261f5199f4bd8ffd95910c8c4224))
* **web:** preflight previews so dead ones never flash into the deck ([#42](https://github.com/sean-reid/randomify/issues/42)) ([170404c](https://github.com/sean-reid/randomify/commit/170404c1739405cb5d290eb9b030a0611aca7758))
* **web:** robust playback - prime autoplay, continuous play, skip dead previews ([#41](https://github.com/sean-reid/randomify/issues/41)) ([79a10b7](https://github.com/sean-reid/randomify/commit/79a10b71fa07d1d8fbf5851079992be82794b0bd))


### Performance Improvements

* **api:** resolve a spin in one DB round trip ([#54](https://github.com/sean-reid/randomify/issues/54)) ([785e7d4](https://github.com/sean-reid/randomify/commit/785e7d4322b7bb21c75aa79d5c17920f5f5d2372))
* **pipeline:** bulk-load with array-bound unnest inserts ([#57](https://github.com/sean-reid/randomify/issues/57)) ([fd7e398](https://github.com/sean-reid/randomify/commit/fd7e398b2c894d057860866767feccb0c94a4b07))
* **pipeline:** pool load DB access with pinned transactions ([#59](https://github.com/sean-reid/randomify/issues/59)) ([ae1367d](https://github.com/sean-reid/randomify/commit/ae1367d904b6caff5a373679d49a16d270630576))

## Changelog

All notable changes to randomify are documented here. Versions follow
[semantic versioning](https://semver.org), and entries are generated from
[conventional commits](https://www.conventionalcommits.org) by release-please
when changes reach the production branch.
