# Nexus backend

The Node HTTP server owns Microsoft Entra sessions, the existing Copilot Studio chatbot routes, and the multi-tenant configuration API. Locally, Vite serves the React app on port 5173 and proxies browser requests to the backend on port 3000. For HTTPS deployments, the backend serves the built React app. The admin workspace is available at `/admin`; administrators can also open it from the chatbot sidebar.

## Setup and access

1. Install Node.js 22.18 or newer and run `npm --prefix backend ci` and `npm --prefix frontend ci` from the workspace root.
2. The server loads `backend/.env`. Copy `backend/.env.example` for a new setup and configure the Microsoft sign-in using the [chatbot setup instructions](../frontend/README.md#connect-your-copilot-studio-agent). The agent connection is optional for an administration-only setup with a single Entra directory.
3. Set the database connection fields in `backend/.env` for a TiDB cluster or MySQL 8 server. Use a user with permission to create the database and its tables and read and write Nexus data. At startup, the backend runs `CREATE DATABASE IF NOT EXISTS`, applies pending migrations, and records them in `nexus_migrations` before accepting requests. You can also initialize the database directly with `npm --prefix backend run migrate`. Enable foreign key checks and pessimistic transactions for TiDB. [TiDB foreign keys](https://docs.pingcap.com/tidbcloud/foreign-key/) · [TiDB transactions](https://docs.pingcap.com/tidbcloud/pessimistic-transactions/)
4. Add at least one Microsoft Entra tenant ID and object ID pair to `NEXUS_SUPER_ADMINS`, restart and sign in as that account. In **Administration → Companies → New company**, enter the company details and Entra tenant ID, then appoint the first company administrator using their user object ID in that tenant. Email and display name are directory labels. For an existing company, register its tenant in the company profile and use **Manage company users** to appoint an administrator from that tenant.
5. Run `npm --prefix frontend run check`, `npm --prefix backend test` and `npm --prefix frontend run build`. Start the process with `npm --prefix backend start`. Deploy the `frontend/dist` and `backend` folders alongside each other. The existing session store and token cache are scoped to one Node process.

| Environment variable | Purpose |
| --- | --- |
| `APP_ORIGIN`, `HOST`, `PORT` | Public origin and server bind address. Use HTTPS for deployed environments. |
| `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET` | Microsoft web authentication. Existing Copilot settings, delegated permissions and optional shared-agent settings are documented in the frontend README. |
| `NEXUS_DATABASE_HOST`, `NEXUS_DATABASE_PORT` | Host and port from the TiDB connection details. The default port is `4000`. Set `3306` for a MySQL server using its default port. |
| `NEXUS_DATABASE_USERNAME`, `NEXUS_DATABASE_PASSWORD` | Database credentials. Use the literal password and quote it in the dotenv file if it includes spaces or `#`. Use an environment secret store in deployment. |
| `NEXUS_DATABASE_NAME` | Database to create and use. Defaults to `nexus`. |
| `NEXUS_DATABASE_LOCAL_PLAINTEXT` | Optional loopback-only override for a local database that lacks TLS. Hosted databases use certificate and hostname verification. |
| `NEXUS_SUPER_ADMINS` | Comma-separated Entra `tenant-id:object-id` pairs. Remove a pair to revoke the platform role. Company membership roles are managed in Nexus. |
| `NEXUS_CONFIGURATION_TOKENS` | Optional JSON object mapping Nexus company UUIDs to unique random Base64URL bearer tokens. Generate each token from at least 32 random bytes and store it in the backend and authorized consumer's secret stores. Keep these credentials out of the browser. |

**Company access** requires an active company with a registered Entra tenant and at least one active company administrator. Nexus enrolls eligible directory members as **Chatbot users**. Guests require explicit enrollment using the user object ID in the registered tenant. Inactive accounts and memberships remain blocked. Chat and JDE actions require an active company authentication orchestration and a verified JDE profile.

### Self-service company onboarding

1. Configure the existing **Company** Entra registration for **Multiple Entra ID tenants**, with a Web callback at `APP_ORIGIN` followed by `/auth/callback`. In **Token configuration → Add groups claim**, select **Directory roles** so Microsoft emits `wids` in the ID token. Keep the delegated Microsoft Graph `User.Read` permission and configure consent in each directory as required by its policy. [Directory role claims](https://learn.microsoft.com/en-us/entra/identity/hybrid/connect/how-to-connect-fed-group-claims)
2. Set `NEXUS_COMPANY_SELF_ONBOARDING=true` and restart the backend. Nexus signs in users through the Entra `/organizations` authority. An Entra Global Administrator can register their signed-in tenant and becomes the company's first Nexus administrator. Nexus uses the verified token tenant ID and reserves it once. A pending company has no workspace or orchestration access.
3. The company administrator submits the Orchestrator base URL and can include the JDE integration username and password when secure credential handoff is enabled. Nexus displays the request under **Administration → Companies**. Use **Draft email to admin** to coordinate the custom connector. Set `NEXUS_ONBOARDING_ADMIN_EMAIL` to prefill the recipient. The email draft excludes credentials.
4. The platform super admin obtains a copy of the company's custom connector, opens the request, and selects **Reveal JDE credentials**. A Company sign-in within the last 15 minutes is required. The admin uses the credentials to create and test the connection, then configures the JDE mapping and active verification orchestration. Confirm connector readiness and select **Approve company**. Nexus activates the company, records the approval, and removes the temporary credentials.
5. Direct sign-in and company registration work before a Copilot Studio service connection is configured. For cross-tenant JDE and chat, configure the [company service-to-service agent](../frontend/README.md#one-shared-agent-for-multiple-customer-tenants). With self-service onboarding enabled, approved Nexus tenant registrations control access to the workspace and replace the manual `CUSTOMER_TENANT_IDS` allowlist. With self-service onboarding disabled, company service mode continues to require that allowlist.

Enable secure handoff by setting `NEXUS_ONBOARDING_CREDENTIAL_KEY` to 32 cryptographically random bytes encoded as hex. Keep the key in the backend's secret store, separate from the database. Nexus encrypts the submitted credentials with AES-256-GCM, records super-admin disclosures in the audit log, and expires credentials after 24 hours. The company administrator can submit replacement credentials while approval is pending. Replacing the encryption key requires resubmitting any pending credentials protected by the old key. If secure handoff is disabled, arrange credential exchange through the organization's approved channel.

### Vendor and customer access

1. Configure the Nexus database so signed-in customers and vendors can find and select participating companies.
2. For Google sign-in, create a Google Web OAuth client with `APP_ORIGIN` followed by `/auth/partner/google/callback` as its authorized redirect URI. Set `PARTNER_GOOGLE_CLIENT_ID` and `PARTNER_GOOGLE_CLIENT_SECRET`. Choose an OAuth audience that permits the external users you expect. [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)
3. For personal and work Microsoft sign-in, create a separate Microsoft app registration with **Accounts in any organizational directory and personal Microsoft accounts**. Add a Web redirect URI with `APP_ORIGIN` followed by `/auth/partner/microsoft/callback`. Set `PARTNER_MICROSOFT_CLIENT_ID` and `PARTNER_MICROSOFT_CLIENT_SECRET`. [Microsoft multitenant configuration](https://learn.microsoft.com/en-us/entra/identity-platform/howto-convert-app-to-be-multi-tenant)
4. Publish a service-to-service Copilot Studio agent with the [partner JDE authorization handler](docs/jde-agent-contract.md#vendor-and-customer-authorization). Set `PARTNER_COPILOT_AGENT_CONNECTION_URL` to its App channel connection string, then set `AGENT_CLIENT_ID` and `AGENT_CLIENT_SECRET` for the separate application identity authorized to invoke it. This keeps the company agent on delegated access. When the company agent is already configured for service-to-service access with `NEXUS_AGENT_AUTH=service` and supports both caller types, omit the partner URL to reuse it. [Copilot Studio service-to-service setup](https://learn.microsoft.com/en-us/microsoft-copilot-studio/agents-experience/integrate-copilot-studio-web-native-apps#configure-service-to-service-s2s-application-access)
5. In each participating company's profile, enable customer chat and configure its verification orchestration. Vendors and customers sign in first, search for a participating company by name or slug, then select **Verify JDE account**. Company administrators can obtain the partner's account reference from the partner and bind it to a JDE account in the trusted agent-side directory after confirming the relationship. A single partner identity can have authorized bindings at multiple companies.

The signed-in partner company search returns up to 20 opted-in, active companies that completed onboarding. The selection lasts for the session. Changing it clears the current verification and order workspace. The agent authorizes each request against the current company and the stable sign-in reference. Email addresses from any provider must not grant JDE access or automatically link accounts.

Company administrators can register orchestrations and restrict access under **Permissions** by application role, specific user, or both. Nexus enforces these rules when returning tool definitions to a connector via the configuration API. Custom orchestration execution requires a connector integration. Existing tools that required business classifications deny access until an administrator saves a new permission rule.

Super administrators can set a company's **JDE connection** from its company details. Enter the Orchestrator base URL, including any non-default port and shared path. If account verification uses a different server, set its own base URL. Register and enable an orchestration of type **Authentication** for the company. Nexus recognizes existing `IT_ORCH_AuthenticateUser` registrations and can select a company's only active Authentication orchestration automatically. Set the verification orchestration name explicitly to choose a different endpoint. Authentication orchestrations are used for verification and excluded from ordinary chatbot tools.

## Database structure

| Tables | Contents |
| --- | --- |
| `companies`, `company_tenants`, `connector_mappings` | Company profiles, branding, instructions, preferences, unique Entra tenant registrations, and optional platform-admin-managed connector mappings. |
| `users`, `memberships` | Stable Entra identities, overall account status, and tenant-specific roles, labels and membership status. The trusted JDE identity JSON column is reserved for verified integration data. |
| `orchestrations`, `orchestration_versions` | Searchable tenant registry and immutable configuration snapshots. Snapshot writes and audit events run in one transaction. Restoring creates a new version and stale edits return a conflict. |
| `execution_logs`, `audit_logs` | Tenant-scoped execution metadata linked to the exact configuration version, and append-only administrative events. Audit events store safe changed field names, statuses and version numbers. |
| `platform_settings`, `nexus_migrations` | Platform preferences and the schema migration ledger. |

## Administration API

All routes below are relative to `/api/admin/`. Use the authenticated Nexus session cookie. POST requests require JSON and the configured application origin. Tenant-scoped routes use `?company=<uuid>`. A company administrator with one assigned active company gets that context automatically. Platform administrators can read aggregate lists and select a company for scoped writes. List endpoints support `page` and `size`.

| Method | Route | Operation |
| --- | --- | --- |
| GET | `context`, `overview` | Role and authorized companies, database-backed metrics and recent activity |
| GET, POST | `companies`, `companies/:id` | Search, create, view and update companies or company settings |
| POST | `companies/:id/mapping` | Save connector mapping |
| GET, POST | `platform` | Platform preferences |
| GET, POST | `users`, `users/:id` | List users and manage tenant memberships and roles |
| GET | `users/:id/permissions` | Inspect a member's effective orchestration access |
| POST | `accounts/:id` | Set platform account status |
| GET, POST | `orchestrations`, `orchestrations/:id` | Search, register, inspect and update the registry |
| GET | `categories`, `orchestrations/:id/versions`, `orchestrations/:id/versions/:version` | Categories and immutable configuration history |
| POST | `orchestrations/:id/{activated,deactivated,archived,restored,duplicate}` | Change status, archive, restore or duplicate within the tenant |
| POST | `schema/{validate,sample,preview,import}` | Validate JSON Schema, validate a local sample, generate a preview or extract draft configurations from an API definition |
| GET | `executions`, `executions/:id`, `audit` | Read paginated logs and inspect sanitized details |

Orchestration writes validate the endpoint as a registered JDE name. Draft 7, 2019-09 and 2020-12 JSON Schema are accepted. The visual editor handles standard property structures and uses an optional `x-nexus-order` annotation to retain explicit field order. Definitions with advanced keywords can be edited in the full JSON editor. Trusted mappings support JSON Pointers through explicitly declared object properties. Use the raw editor for array-item constraints or other schema patterns outside the visual editor. Swagger and OpenAPI imports process JSON or YAML, extract JSON request and successful response schemas where available, and resolve local references without making network requests. Admins review and save each selected import.

## Future MCP integration

`GET /api/configuration/:companyId?user=<nexus-user-uuid>` is an SDK-independent read-only endpoint. Authenticate it with the tenant's bearer token. The caller must resolve an authenticated user's Nexus ID and use the credential for the authorized company. Nexus verifies that the company is ready for chatbot access and the user has an active membership in its registered tenant. It returns the current versions of active, permitted tools and the company's connector identifier if configured. Restricted access defaults to deny. Populated permission groups must all match, with alternatives within a group. Trusted inputs are omitted from the agent-facing schema.

The future adapter needs to verify identity, company, authorization, confirmed intent, endpoint and complete prepared parameters before execution. It can persist sanitized completion metadata with `recordExecution` in `src/admin/execution-log.mjs`. The registry and sample validator run independently of a live JDE execution or Power Platform resource provisioning. The administration phase does not populate execution records.

The configuration response includes `jdeConnection` for a configured mapping with an active verification orchestration. Its `verificationBaseUrl` falls back to the company base URL. If the configured verification orchestration is disabled or archived, the API withholds the new connection and its execution tool. Nexus also sends the selected orchestration and verification base URL with the `authenticate` event. The published Copilot Studio topic must use this metadata to route verification to the correct company connector.

## Verification

The automated suite covers the existing chatbot contract, tenant isolation and role checks, protected execution mappings, JSON Schema and sample validation, Swagger and OpenAPI import, versioning and restoration, the read-only service API, and audit and execution metadata. The integration tests use a disposable SQLite database with MySQL syntax translated in the harness. Run the migration and Microsoft sign-in against the target environment before rollout.
