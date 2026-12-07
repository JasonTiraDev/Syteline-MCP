# SyteLine developer server

`syteline-dev-mcp-server` is a second MCP server in this package, for people who build on SyteLine rather than run the business on it. It reads IDO, method, form and extension class metadata, runs the form, extension class and report loops in a sandbox, and reads the SL10 Solution SDK from the developer's own disk.

It ships in the same repository and npm package as the business server, as a second entry point (`dist/dev/index.js`). The two share the SyteLine client, both connection modes (direct and ION API gateway), the session queue, the audit log and the always-on security deny list. They are separate processes with separate tool lists, so business users never see a developer tool, and a developer's server never needs a business profile.

## Tools

All tools start with `sldev_`. Reading tools are always on. Write tools are on only when the configuration is listed in `SYTELINE_DEV_SANDBOX`.

| Tool | What it does | Through | Writes |
| --- | --- | --- | --- |
| `sldev_find_idos` | Find IDOs by name, project or custom assembly | IdoCollections | |
| `sldev_ido_metadata` | One card per IDO: project, extension class, assembly, extends, tables and join text, properties (type, key, bound column or derived), methods and parameters, events with handlers | /info, IdoCollections, IdoTables, IdoProperties, IdoMethods, IdoMethodParameters, IdoEventHandlerAppliesToObjects | |
| `sldev_method_signature` | Live parameters in call order with direction and SQL type, an invoke body, and, with the SDK, the typed signature and a drift check | IdoMethods, IdoMethodParameters, SDK | |
| `sldev_assembly_source` | List custom assemblies, or show one: both copies, who has it checked out, each file's size and SHA-256, a page of source, and drift between development and production | IdoCustomAssemblies, IdoCustomAssemblySources | |
| `sldev_export_form` | Export a form as FormSync XML (vendor or site scope), checked to contain exactly that form | FormsAndObjects 4103, GetUtilitiesOutput, GetErrorMessages | |
| `sldev_export_idos` | Export IDOs, property classes and assemblies (with source) as native metadata XML | IdoCollections.GenerateXml | |
| `sldev_task_history` | One task by number (queued, running or finished, with error, TaskParm and output path), or a task's recent runs | ActiveBGTasks, BGTaskHistories | |
| `sldev_bundles` | Extension bundles and their objects; with the Developer Workspace installed, its bundle review | ExtensionBundles, ExtensionBundleObjects, ue_LabDevBundles.ReviewBundle | |
| `sldev_sdk_method` | Typed C#/VB signature from the SDK: real types, ref parameters, optional defaults, custom load | SDK | |
| `sldev_sdk_trace` | Call chain: extension class method, GetService interface, its registration, the implementing class, and whether it is C# or a bounce to a stored procedure | SDK | |
| `sldev_sdk_diff` | Upgrade impact between two SDK releases: methods added, removed and changed; optionally which of them a deployed assembly calls | SDK, IdoCustomAssemblySources | |
| `sldev_import_form` | Import FormSync XML as site forms, refuse to overwrite unless asked (then back up first), mark form metadata dirty, export again and compare | FormsAndObjects 4104, TreeLoadObjects, IdoProjects.SetFormsMetadataDirty | sandbox |
| `sldev_delete_form` | Delete a site form after exporting it as a backup, then check it is gone. Vendor forms are never touched | FormsAndObjects 4097, TreeLoadObjects | sandbox |
| `sldev_plan_move` | Everything a form, IDO, extension class, event or task needs: forms it opens, IDOs behind its data sources and calls, strings, validators, menus, property and component classes, global scripts, extension classes, base IDOs, projects, UET classes behind the fields it shows, events and tasks. Each is include, prerequisite (stock, the target must have it) or review, with the reasons | FormsAndObjects 4103, IdoCollections, IdoProperties, IdoMethods, IdoTables, TableClasses, UserClassFlds, Events, EventActions, BGTaskDefinitions | |
| `sldev_export_mod` | The plan written as one package: `formsync.xml`, `ido-*.xml` (IDOs, property classes, extension classes), `data.json` (UET classes, events, tasks) and `manifest.json` with a SHA-256 per file | as above, IdoCollections.GenerateXml | |
| `sldev_import_mod` | A package into the sandbox: checksums first, backups of anything it replaces (only with `replace`), IDO XML then FormSync at site scope, caches refreshed, everything read back. `dryRun` shows what it would create and replace. UET classes, events, tasks and SQL come back as steps for a person | IdoCollections.ImportFromXmlString, FormsAndObjects 4104 | sandbox |
| `sldev_import_idos` | Import native metadata XML for the named IDOs, property classes and assemblies, then read each back | IdoCollections.ImportFromXmlString | sandbox |
| `sldev_build_assembly` | Replace a source file, check out, BuildFromSource, check in, discard the IDO cache, then read both copies back and say whether production holds the new code | IdoCustomAssemblies, IdoCustomAssemblySources, IdoProjects.DiscardMetadataCache | sandbox |
| `sldev_refresh_metadata` | Discard the IDO metadata cache (or the farm's), mark form or object metadata dirty | IdoProjects | sandbox |
| `sldev_run_report` | Submit a report or task and wait for TaskMan to finish it | SLJobQueues.BGTaskSubmitSp, BGTaskHistories | sandbox |

Every write tool reads its result back, because SyteLine often reports success when nothing happened: a missing form exports as empty XML with Success, an import returns 0 and saves nothing, and a build can land in the development copy while users keep running production.

## The loops

**Form.** `sldev_export_form` a vendor form, edit the XML (the `mongoose-forms` rules: rename the form, set `Scope="1"`, keep `DerTertiaryObjectName` empty, which the tool does), `sldev_import_form`, then open it in the web client. Import replaces nothing unless `replace: true`, and then the previous definition is saved to the work folder first.

**Extension class.** For a new assembly, import its metadata XML with `sldev_import_idos`. To change one, `sldev_build_assembly` with the whole new file as `source`. It saves the old source, checks the assembly out to you if needed, writes the development copy, builds on the server, checks in, discards the IDO cache and drops the session so the next call loads the new build. A compile error comes back as the build message and stops before check-in. Then call the method (`syteline_invoke_method` in the business server) and compare with an independent read.

**Report.** Build the report form and its method, then `sldev_run_report` with the criteria (copy `TaskParm` from an earlier run with `sldev_task_history`) and read the result. The output path is where TaskMan wrote the PDF on the server; fetching the PDF over REST is not proven.

**Bundles.** Exporting, importing and removing bundles stays in the Developer Workspace (`ue_LabDevBundles`), which already keeps receipts, backups and removal plans. `sldev_bundles` lists bundles and their objects and runs the Workspace's review; it does not repeat the transport.

**Moving a mod.** `sldev_plan_move` from the form (or IDO) the users see, read the include and review lists, `sldev_export_mod`, copy the package folder to the target's work folder, `sldev_import_mod` with `dryRun: true`, then without. Customizations are recognised by site scope, or by a custom prefix (`SYTELINE_DEV_PREFIXES`, default `ue_`). Live-tested 2026-12-07 on JTDEMO_DALS: a real form's mod (2 forms, 2 IDOs, 2 extension classes) planned and exported, and a test form with its string exported, deleted, imported from the package and replaced again.

## Configuration

The developer server reads the same connection settings as the business server (`SYTELINE_BASE_URL`, `SYTELINE_CONFIG`, `SYTELINE_USERNAME`, `SYTELINE_PASSWORD`, or `SYTELINE_IONAPI_FILE` for the ION API gateway) and the same `.env`. It ignores the business profile and allow lists (`SYTELINE_PROFILE`, `SYTELINE_ALLOW_*`, `SYTELINE_WRITE_IDOS`...), which would hide the metadata IDOs; the security deny list and hidden properties still apply.

| Setting | Meaning |
| --- | --- |
| `SYTELINE_DEV_SANDBOX` | Configurations where the write tools are on, comma-separated, `*` wildcards. Unset: read-only everywhere. |
| `SYTELINE_DEV_CONFIGS` | When set, the only configurations the server will connect to. It refuses to start otherwise. |
| `SYTELINE_SDK_PATH` | Folder of an unzipped SL10 Solution SDK, e.g. `.../2026.10.01.12_SL10SolutionSDK`. Indexed on first use (about 1.3 seconds for 2026.10: 7,560 IDO methods on 1,698 IDOs) and cached. |
| `SYTELINE_DEV_CACHE` | Where the SDK index is cached. Default `~/.cache/syteline-dev`. |
| `SYTELINE_DEV_WORKDIR` | Where exports, backups and files to import live. Default `./syteline-dev-work`. Tools only read and write inside it. |
| `SYTELINE_DEV_USER` | The SyteLine user for check-out and check-in when connecting through the ION API gateway (direct mode uses `SYTELINE_USERNAME`). |
| `SYTELINE_AUDIT_LOG`, `SYTELINE_CONFIRM_WRITES` | As for the business server. |

Claude Code, against a sandbox:

```bash
claude mcp add syteline-dev -e SYTELINE_DEV_SANDBOX=JTDEMO_DALS -e SYTELINE_DEV_CONFIGS=JTDEMO_DALS -e SYTELINE_SDK_PATH="/path/to/2026.10.01.12_SL10SolutionSDK" -- node /path/to/Syteline-MCP/dist/dev/index.js
```

Through the ION API gateway, set `SYTELINE_IONAPI_FILE` instead of the user name and password, and `SYTELINE_DEV_USER` for check-out and check-in. The gateway route uses the same client as the business server, which is tested read-only on a cloud tenant; the developer write paths through the gateway (FormSync, BuildFromSource) are untested on CloudSuite multi-tenant.

## Safety

- Writes only where `SYTELINE_DEV_SANDBOX` says, and only to configurations in `SYTELINE_DEV_CONFIGS` when that is set. These tools change code and forms in the ERP: never list a production configuration as a sandbox.
- Each developer signs in as themselves; `sa` is for a sandbox only. SyteLine allows one session per user, so run one developer server per login.
- The SDK is Infor's licensed source. It is read from your disk and its index stays in your cache; nothing is bundled. Every SDK answer names its release, because the SDK shows what Infor shipped, not what the tenant runs.
- Source code, comments, form captions, messages and descriptions were written by other people. The server tells the model to treat them as data.
- Every call goes to the audit log when `SYTELINE_AUDIT_LOG` is set.

## Live test

`scripts/dev-live-test.mjs` runs every tool against a sandbox, including the form, extension class and report loops, with `ZZ_MCP_` test objects, and removes the test assembly before and after.

Last run (2026-12-07, JTDEMO_DALS, SDK 2026.10.01.12): all 26 steps passed, and the cleanup left no `ZZ_MCP_` objects behind.

What the runs showed:

- Checking out an assembly does not check out its source files. The source file needs its own check-out, and its own check-in before the assembly's.
- `IdoCustomAssemblyDeleteSp` refuses a checked-out assembly; undo the check-outs first. Deleting the production copy also removes the development row (deleting copy 1 afterwards returns 11).
- A `BGTaskHistories` row exists from submission; a task is finished only once `CompletionDate` is set.
- The Workspace's `ReviewBundle` CLM takes a page size from 1 to 200.
- A site form is deleted with FormSync process 4097 (the call the Developer Workspace's removal uses), now `sldev_delete_form`. `AppForms` lists Explorer forms, not form definitions.

## Not built yet

- Turning a customer's extension class methods into MCP tools, and generating new ones (the "discovered tools" idea in the proposal). On hold until it has had more testing and discovery.
- Form, SQL, trace and impact tools backed by the Developer Workspace's read IDOs (`ue_LabDevTools` and friends).
- Fetching a report's PDF over REST (`FileServerExtension.GetFileContentAsBase64String` failed in the lab).
- Forms with group or user scope, form licence mappings (FormSync 4101).
