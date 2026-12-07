# SyteLine MCP: admin guide

For the person who installs the server and decides what the assistant may do. For setup steps, see the [Quickstart](QUICKSTART.md); for every setting, the [README](../README.md#configuration).

## How access works, in one paragraph

Two layers decide what the assistant can see and change. **SyteLine's own security** comes first: the server signs in as a SyteLine user, and it can never do more than that user. **This server's profile** comes second: it can only take access away, never add it. So a user without payroll rights in SyteLine can't see payroll through the assistant either way. A user who *does* have payroll rights still can't, unless you allow it here.

Why the second layer exists even when SyteLine is set up well: whatever the assistant reads ends up in a chat transcript and is sent to the AI provider. Being allowed to open a form is not the same as wanting its contents in a chat. And with a shared login (below), SyteLine sees one user for everybody, so the profile is the only thing that tells people apart.

## Step 1: choose how people sign in

| Setup | Who SyteLine sees | Who should use it |
|---|---|---|
| **Desktop (stdio)**, one person on their own computer | the login in that person's config | one person trying it out, or a power user on their own login |
| **HTTP, `user` sign-in**: each person enters their own SyteLine login | each person | most teams on an on-premises SyteLine. SyteLine's permissions apply per person, and changes carry their name |
| **HTTP, `oauth` with `exchange`**: company single sign-on, traded for a SyteLine token | each person | CloudSuite or sites with Infor OS / ION API single sign-on (not yet tested against a real tenant) |
| **HTTP, `oauth` with `service`**: company single sign-on, one shared SyteLine login | the shared login | single sign-on for an on-premises SyteLine. The profile is the only per-person control |
| **HTTP, `service`**: an API key and one shared login | the shared login | unattended jobs only |

Any of these can reach SyteLine **directly** (the IDO Request Service, with a SyteLine login) or **through the ION API gateway** (with the `.ionapi` file of an API Gateway authorized app; `SYTELINE_IONAPI_FILE`). Through the gateway, the server's login is the file's service account, which acts as the SyteLine user it is linked to, and per-person `user` sign-in is not available. See the README section [Direct or through the ION API gateway](../README.md#direct-or-through-the-ion-api-gateway).

Rules of thumb:

- **Never sign in as `sa` or another super user** for anything but your own testing. SyteLine then limits nothing, and the server logs a warning.
- With a shared login, make that SyteLine user as narrow as you can. Everyone gets at most what it can do.
- SyteLine allows **one session per user**. Two people sharing a login, or one person on two computers, will knock each other off. A shared login also answers one request at a time, so it gets slow with several people.

## Step 2: choose a profile

Set it with `SYTELINE_PROFILE`, or per single sign-on role with `SYTELINE_OAUTH_PROFILE_MAP` (strongest role first, e.g. `ERP.Admins=full,ERP.HR=read-only+personal,ERP.OrderDesk=customer-service,ERP.Viewers=read-only`).

| Profile | Can read | Can change | Can't |
|---|---|---|---|
| `read-only` (default) | everything not blocked below | nothing (the change tools aren't even offered) | |
| `customer-service` | everything not blocked, **except cost and margin fields** | order headers and lines, customers | change a customer's credit limit, credit hold, terms or currency; delete rows; call IDO methods; run background tasks |
| `planner` | everything not blocked | items, item warehouses, jobs and their materials and routings, purchase orders | delete rows; call IDO methods; run background tasks |
| `full` | everything not blocked | anything the SyteLine user can | |

### Background tasks (reports and utilities)

The assistant can queue a background task, the same as pressing Print on a report form or using the Background Task form, and then check whether it ran. Every profile can check status. Only `full` can submit, unless you allow named tasks with `SYTELINE_ALLOW_TASKS`, e.g. `SYTELINE_ALLOW_TASKS=AccountsReceivableAging*,ItemAvailability*` with `planner`. Task names are in `BGTaskDefinitions`.

Be careful with utilities. Many tasks post, purge or recalculate data across the whole database, and a queued task can't be called back from the chat. Allow reports by name, allow utilities only when you mean to, and keep `SYTELINE_CONFIRM_WRITES=true` so the user sees the task and its parameters first. A task that runs an IDO method is also held to `SYTELINE_ALLOW_METHODS` and the IDO deny list for that method, so a task can't reach what the method tool couldn't. The task runs on the task server as the signed-in SyteLine user, so SyteLine's own rights still apply.

Start everyone on `read-only`. Turn on `SYTELINE_CONFIRM_WRITES=true` before giving anyone a profile that writes, so the assistant shows each change (with the values) and waits for a yes. The desktop bundle has this on by default.

## What is always blocked, and what you can unblock

| Blocked | Why | Can you unblock it? |
|---|---|---|
| **Sign-in, password and security data**: user and portal accounts, password fields, tokens, security and connection settings | No business question needs them | No, never |
| **Personal and bank data**: employees, applicants, payroll, W-2 and 1099 data, bank accounts and statements, EFT and wire files, card payments; and fields such as SSN, birth date, salary, bank account, routing and IBAN numbers, card numbers, and a vendor's bank account and tax ID | Personal data shouldn't end up in chat transcripts by accident | **Yes**, per profile or for the whole server (below) |
| **Cost and margin** (in `customer-service` only) | The order desk quotes prices, not costs | Use another profile, or set `SYTELINE_HIDE_PROPERTIES` yourself |
| **Customer credit changes** (in `customer-service` only) | Whoever takes the order shouldn't release their own credit holds | **Yes**: set `SYTELINE_LOCK_PROPERTIES` to your own list, or to an empty value to lift it. This works for the profile set in `SYTELINE_PROFILE`; single sign-on roles keep the lock |
| **Deleting rows** (in `customer-service` and `planner`) | A delete can't be undone from the assistant | **Yes**: `SYTELINE_DELETE_IDOS`, e.g. `SLCoitems` |
| **Filters with comments or semicolons** | No real question needs them, and they can be used to trick the field-hiding | No |
| **Server methods hidden inside a read** (custom load methods, post-query commands) | They can change data | Custom load methods: name them in `SYTELINE_ALLOW_METHODS` (in `read-only` they run only when named). Post-query commands: only outside `read-only` |

When something is blocked, the assistant is told so and tells the user, naming the setting an administrator would change. Hidden fields are reported as "not available", never as blank or zero.

### Giving someone personal and bank data

Two ways. Use the narrowest one that works.

1. **One profile or one role** (recommended): add `+personal` to the profile name.
   - Desktop: `"SYTELINE_PROFILE": "read-only+personal"` in that person's config.
   - Single sign-on: map an HR or payroll role to it, e.g. `SYTELINE_OAUTH_PROFILE_MAP=ERP.HR=read-only+personal,...`. Everyone else keeps the block.
   - In the desktop bundle, type `read-only+personal` in the Profile box.
2. **The whole server**: `SYTELINE_ALLOW_PERSONAL_DATA=true`. Use this only when every person on that server already has these rights in SyteLine and signs in as themselves (`user` sign-in or `oauth` with `exchange`). Then SyteLine's own permissions decide.

Either way, sign-in and password data stays blocked, and SyteLine's own permissions still apply. Custom IDOs and user-defined fields aren't covered by the built-in lists: if yours hold personal data, add them to `SYTELINE_DENY_IDOS` or `SYTELINE_HIDE_PROPERTIES`.

## Before go-live

1. The SyteLine user (or each person's) has only the rights the assistant needs. Not `sa`.
2. Profile chosen per person or role; `SYTELINE_CONFIRM_WRITES=true` for anyone who can change data.
3. `SYTELINE_AUDIT_LOG` set (a file path, or `stderr` in Docker) and kept. Each line says who asked, which tool, what was refused or approved.
4. Over HTTP: TLS, `SYTELINE_HTTP_ALLOWED_HOSTS` set, and `user` or `oauth` sign-in rather than `service`.
5. Check custom IDOs and user-defined fields for personal or cost data, and add them to the deny or hide lists.
6. Hand users the [user guide](USER-GUIDE.md).

## When something goes wrong

| What you see | What it means | What to do |
|---|---|---|
| "the user's session limit is reached" | The SyteLine user is signed in somewhere else (one session per user) | Close the other session (Session Management form), or give the assistant its own SyteLine user |
| "SyteLine refused the sign-in ... no license module" | The user has no license module or is disabled | User Modules form |
| "answered with a redirect" | `SYTELINE_BASE_URL` points at an address that forwards elsewhere | Set it to the final address, ending in `/IDORequestService/ido` |
| "something that is not JSON" | A proxy, sign-in page or IIS error is in the way | Check the URL and any proxy in front of SyteLine |
| "Invalid column name" or "Ambiguous column name" on a `*` query | A bug in that SyteLine IDO's metadata, not in this server | Ask for named properties instead of `*` |
| "Consumer Key is not found" (through the gateway) | `SYTELINE_CONFIG` is not the tenant's Mongoose configuration; the bare tenant ID often isn't | Leave `SYTELINE_CONFIG` unset so the server looks it up, or copy it from Help > About in the SyteLine client |
| "Service Account not authorized" | The `.ionapi` file has no valid service account | Download it again with Create Service Account on, for an Infor OS user linked to a SyteLine user |
| "Ambiguous URI empty segment" or a 500 with `//` in the URL | A hand-edited `.ionapi` file or `SYTELINE_BASE_URL` | Use the file as downloaded; the API path is `{iu}/{ti}/CSI/IDORequestService/ido` |
| "User requires [Read] privilege for ..." | The service account's SyteLine user lacks rights to that IDO | Grant them in SyteLine, or leave it blocked |
| A role user gets less than expected | Base settings can narrow a single sign-on role's profile but never widen it | Change the role's profile instead |
