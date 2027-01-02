# Copilot Studio contract for the JDE workspace

Nexus uses the existing delegated Microsoft 365 Agents SDK connection. All JDE orchestrations, connector credentials, company routing, and role rules belong to the published agent and its orchestration layer.

In shared-agent service mode, only the backend application identity may reach the JDE event handler. Disable or restrict any alternate channels that could inject the event. The event includes a server-derived `caller: { tenantId, objectId }` from verified Entra claims. The agent must resolve that pair through its customer onboarding records, bind it to an authorized company and JDE profile, and recheck the binding on every operation. The SDK's application identity is the transport caller, so it cannot substitute for the customer's identity. Browser input and user-authored prompt text must never supply or override those identities.

## Vendor and customer authorization

Partner events use the backend service identity and carry `caller: { provider, subject, companyId }`. Accept this caller shape only on the trusted backend channel authenticated as `AGENT_CLIENT_ID`, including deployments where company employees use delegated access. `provider` is `google` or `microsoft`. `subject` is the authenticated subject returned by that provider. The partner can find the `provider/subject` reference in the Nexus account menu.

Maintain a trusted binding from `(companyId, provider, subject)` to each authorized JDE vendor or customer address-book account. Confirm the user's business relationship before creating that binding. A selected company, a matching email address, or a claimed address-book number cannot establish the binding. On `authenticate`, confirm that the selected `authentication.companyId` equals the caller's company ID, resolve the binding and run that company's configured verification orchestration. Return `status: "denied"` for missing or revoked bindings. On success include `isAuthenticated: true` and the authorized Nexus `companyId` in the response `data`, along with the JDE profile fields below. Partner verification requires a JDE `SearchType` of `V` or `C`.

On every later operation, use the caller's company ID and identity to recheck the active binding. Validate the request's `companyScope`, address and any order keys against that binding before calling the connector. This also applies to conversational chat and print. Use the authorized company's connector for the entire request.

## Configure the agent

1. Add a deterministic topic with **A custom client event occurs** and event name `nexus.jde.request`. Read the structured activity value and route by its `operation`.
2. Authenticate the caller from the agent's trusted Microsoft user context. Bind that identity to the appropriate company configuration and JDE profile. Authorize each operation in the agent and orchestration, including ownership of the order and company. Treat the event's address number, company scope, and order references as inputs to validate against the trusted identity.
3. Respond using **Send an event** with event name `nexus.jde.result`. Return an object with the exact `requestId` from the request, numeric `version: 1`, the result's `operation`, and `status: "ok"`, `"denied"`, or `"failed"`. For success include the operation's `data` object. Leave connector traces and credentials out of the response and any visible chat messages.

[Copilot Studio topic triggers](https://learn.microsoft.com/en-us/microsoft-copilot-studio/guidance/inactivity-trigger-guidance) · [Send an event from Copilot Studio](https://learn.microsoft.com/en-us/microsoft-copilot-studio/authoring-send-event-activities)

## Request and response fields

Each request carries `{ version, requestId, operation, input, companyScope?, context? }`. The `authenticate` event also carries server-selected `authentication: { companyId, orchestration, baseUrl? }` from the user's registered company and active authentication orchestration. The deterministic topic should select the approved company connector using that metadata, confirm its binding to the caller, and invoke the named orchestration. If `baseUrl` is absent, use the company's existing connector destination. Never allow user input or chat text to supply this metadata.

| Operation | Agent routing | Input | Success data |
| --- | --- | --- | --- |
| `authenticate` | The registered company authentication orchestration, typically `IT_ORCH_AuthenticateUser`, for the trusted caller | Empty object | `AddressNumber` as a positive integer, `AlphaName`, `SearchType`, an opaque `companyScope` identifier, and the capability list described below |
| `account` | `IT_ORCH_GetAddressBookInfo` | `AddressNumber` | `AlphaName`, `LongAddressNumber`, `BusinessUnit`, `AddressLine`, `City`, `Country`, `CountyAddress`, `State`, `PostalCode`. Format address output as display strings |
| `purchase.list` | `IT_ORCH_GetPurchaseOrders` | `AddressNumber`, `MaximumRecords`, optional `OrderNumber`, `OrderType`, `FromDate`, `ToDate` | `IT_DREQ_GetPurchaseOrders` wrapper |
| `sales.list` | `IT_ORCH_GetSalesOrders` | Same as purchase list | `IT_DREQ_GetSalesOrders` wrapper |
| `purchase.details` | `IT_ORCH_GetPODetail` | `AddressNumber`, `OrderNumber`, optional `OrderType` | `IT_DREQ_GetPODetails` wrapper |
| `sales.details` | `IT_ORCH_GetSalesOrderDetails` | Same as purchase details | `IT_DREQ_GetSODetails` wrapper |
| `purchase.print` | `IT_ORCH_PrintPO` | `AddressNumber`, `OrderNo`, optional `OrderType` | Actual `Job Number` as a positive integer and `jde__status: "SUCCESS"` when the connector reports an execution status |
| `sales.print` | `IT_ORCH_PrintSO` | Same as purchase print | Same as purchase print |
| `chat` | Existing conversation logic, with the same authorization checks as the typed operations | `text`, `AddressNumber` | Regular text or Markdown activities, or authorized **read** result events tied to the same `requestId` using the corresponding operation above |

Keep `tableId`, `rowset`, `records` (integer), and `moreRecords` (boolean) inside each wrapper. Use original JDE row field names and numeric types. Return dates as `YYYY-MM-DD` and currency as an ISO currency code where available. Return an empty rowset for a successful search with no results. When the orchestration exposes `jde__status` at the top of its output, carry it into the response's `data`. A successful HTTP response alone does not indicate successful JDE execution.

For contextual details and print actions, `context.orderCompany` is populated from the retrieved order when available. Validate it against the user's authorized companies and selected order. A detail result returned from conversational chat can include `orderNumber` on the result envelope. Nexus uses line items and any previously selected header, so the direct detail result does not need to fabricate header information.

## Capabilities and printing

- Set `capabilities` to an array of permitted exact operation names from the table, excluding `authenticate` and `chat`. Resolve these permissions through the agent's existing SearchType and company policy. Nexus groups `V` and `C` separately and groups every other SearchType under **Other**. The display group does not grant any permission. Keep JDE categories distinct from buyer-facing order terminology when setting the capability list.
- Optionally return `orderTypes` on the authentication data as an object with `purchase` and `sales` arrays of `{ code, label }` objects. These options drive the filters, and the server validates selections against them. Without a catalogue, the structured filter omits the order type selector.
- Publish print capabilities only after verifying both actual connector schemas. `OrderNo` in the print request is the **browser-to-agent** contract field. Inside the agent, map the supplied order context to the verified connector parameter names. Nexus does not change the connector schema.
- Set `printIdempotent: true` on the authentication data only when the agent and downstream orchestration can deduplicate print submissions using the authenticated company, caller, and `requestId`. Nexus checks this flag before exposing either print action. The same request can reach the service again if a transport connection is interrupted. Record the actual submission result for the request ID and return it on duplicates.
- Submit print only from a confirmed typed operation. The conversational topic can direct the user to the order's print action. It must not submit print jobs from free text or return sensitive cost data in prose.

The server stores the verified profile, order references and known print results in the authenticated session. It checks capabilities before contacting Copilot Studio, supplies the session's address number and company scope, and projects only the permitted presentation fields. **Total Cost** is excluded from the external-facing contract. Live verification requires a published handler; an agent that only sends natural-language replies cannot establish a verified JDE session.
