# Worker and SQS trust boundary (AUTH-06)

The MVP input queue accepts **trusted internal producers only**. AWS authenticates SDK calls using IAM credentials and signed requests. Keycloak authenticates HTTP callers; a Keycloak role or provider ID in a message is never an SQS credential. The worker does not run HTTP authentication guards or revalidate an initiating token. It validates the strict business envelope and financial invariants, then uses persistent inbox/idempotency handling.

Internal producers are privileged financial admission services. Before enqueueing an external caller's operation they must authenticate that caller, enforce its provider identity, permissions and current wallet grant, and construct only the admitted business envelope. The current HTTP handler commits directly to PostgreSQL; it does not enqueue requests. This phase does not add an external queue ingress endpoint or a generic authorization-bypassing producer API.

Do not distribute producer-role credentials to external providers. The shared input queue permits an internal producer to submit multiple provider namespaces; IAM cannot authorize the JSON body. Direct external queue access requires separate provider queues/roles with trusted consumer identity mapping, or authenticated ingress with the same admission rules as HTTP. Treat envelope provider IDs, correlation IDs and SQS message attributes as untrusted data, never proof of identity.

## Roles and policy generation

| Role | Allowed runtime operations |
| --- | --- |
| Internal producer | Discover/inspect input queue and send admitted work |
| Worker | Discover queues, receive/delete/change visibility on input, send events and application DLQ records |
| API | Discover/inspect the three queues for readiness; no send or receive |
| Event reader | Discover/inspect and consume integration events |
| Deployment | Queue provisioning, policies, inspection and privileged recovery; never a workload identity |

Roles must be distinct, exact same-account `arn:aws:iam::...:role/...` ARNs. Wildcards, STS session ARNs, cross-account roles, overlapping workload identities and duplicate queue names are rejected. The initial implementation supports the commercial AWS partition. Runtime clients use the AWS SDK default credential provider chain, including temporary workload-role credentials and their refresh; no credentials are embedded in application code or envelopes.

1. Copy [the example](../infra/sqs/trust.example.json) to a deployment-specific file and replace the account, region, queue names and role ARNs. The example account is a placeholder.
2. Render a reviewable bundle without contacting AWS:

   ```powershell
   bun run auth:sqs:policies infra/sqs/trust.local.json > sqs-policies.json
   ```

3. Create the IAM roles through your deployment system. Restrict each role's assume-role trust policy to its actual workload/service identity, and restrict who can attach policies or pass roles. Attach each generated `rolePolicies[].policy` to its corresponding role. The application does not create roles, attach IAM policies, or manage assume-role trust.
4. As the deployment role, remove `SQS_ENDPOINT` and the local `test` AWS credentials from the environment. Set `AWS_REGION`, the three `SQS_*_QUEUE_NAME` values and `SQS_TRUST_CONFIG` to the reviewed configuration. Run `bun scripts/setup-queues.ts`. No configuration means setup fails before broker mutation, except for explicitly local emulator endpoints.
5. Run the API, worker, producer and event reader with their separate workload roles. Do not give workloads deployment credentials or broad SQS administration privileges.

Queue setup installs resource policies when creating queues and reconciles them on repeat runs, without purging messages or replacing queue URLs. Existing queue ARNs must match the reviewed configuration. Policy updates can take time to propagate; complete verification before opening ingress. A failed multi-queue setup is not atomic: keep producers stopped and rerun to reconcile. Role deletion/recreation can require reapplying resource policies.

The policies explicitly deny input sends outside producer/deployment roles, input consumption outside worker/deployment roles, event sends outside worker/deployment roles, event consumption outside event-reader/deployment roles, and queue administration outside deployment. TLS is required, including for deployment. Workers can send application-invalid messages to the DLQ; native SQS redrive is scoped to the exact input queue and account. `RedriveAllowPolicy` also permits only that source queue. Deployment is the sole DLQ reader and recovery authority. Queue setup enables SQS-managed encryption; customer-managed KMS keys need separate KMS permissions and are outside this template.

For controlled DLQ recovery, the deployment role may inspect, validate and resend a corrected business envelope using `SendMessage` on input. Preserve the original business/idempotency identity where applicable. Automated bulk `StartMessageMoveTask` redrive is not supplied; it requires reviewing destination policy and the recovery procedure separately. Administrative credentials can change the trust policy and are intentionally outside the workload threat boundary.

The design follows AWS guidance on [least privilege queue policies](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-least-privilege-policy.html), [SQS security practices](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-security-best-practices.html) and [explicit-deny precedence](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-using-identity-based-policies.html).

## Durable work and revocation

Never put bearer tokens, access/refresh tokens, client secrets or authorization headers in durable envelopes, business data, attributes or identifiers. The envelope parser rejects additional credential fields; business-field validation rejects additional data fields. Internal producers must also keep attributes and their own logs free of credentials. No worker token-expiry exception exists because there is no bearer token in queued work.

Once admitted, work remains accepted through queue delay, retries, worker restart, initiating-token expiry and later grant revocation. Reference retry and outbox publishing likewise operate on already accepted database state. Revocation blocks new HTTP admissions and lookups; it does not cancel committed/pending work. Inbox and global idempotency identities remain unchanged by transport credentials. Canceling accepted operations would need a separate explicit business contract.

## Local setup and verification

The root LocalStack port is bound to `127.0.0.1:4566`. Local containers use the private Compose network. Local `test` credentials are public development values and provide no provider isolation. LocalStack here verifies transport and policy storage, **not AWS IAM authorization enforcement**. Keep that endpoint and the Docker network private. This is a deliberate local development boundary, not evidence that anonymous or wrong-role AWS requests are rejected.

With PostgreSQL and LocalStack running, set the same `TEST_DATABASE_URL` and local `TEST_SQS_ENDPOINT` used by [the system suite](TESTING.md), then run:

```powershell
bun run test:auth:sqs
bun run test:system
```

Coverage includes the generated policy decision matrix (explicit-deny precedence, TLS, producer/consumer isolation, administration, native DLQ source), invalid configurations, credential-free message shape, fresh and repeat provisioning with/without reviewed policies, and real PostgreSQL/LocalStack recovery. The token-expiry test uses explicit JWT verification times rather than waiting five minutes: the credential verifies at admission time, is expired at processing time, and is never sent to SQS. A revoked grant and injected transient failure do not prevent one eventual debit after constructing a fresh consumer/persistence context; replay adds no effects.

Before any AWS deployment, additionally verify with real assumed-role credentials in a disposable account/queue set:

- Internal producer send succeeds; external provider, API, event reader, worker and anonymous input sends fail, including a wrong role with an otherwise broad identity-policy allow.
- Only worker/deployment can consume input. Producer cannot purge, delete or change policies; API can perform readiness discovery only.
- Worker can publish events and malformed-envelope DLQ records. Only event reader/deployment can consume events; only deployment reads the DLQ.
- Non-TLS calls fail. SQS-managed encryption and exact-source redrive attributes match the rendered bundle.
- Native source redrive and application DLQ routing work; an unrelated source queue cannot use this DLQ.
- Temporary workload credentials refresh, queue-policy propagation completes, and accepted work survives producer credential expiry and worker restart.

No live AWS IAM acceptance is claimed by the local suite. These deployment checks require account-specific roles and credentials and do not run against the user's local development queues.
