# Infrastructure

OpenTofu for the AWS side of the pipeline jobs, in account 559650868504, region us-west-2 (plus the us-east-1 EventBridge rules that forward root sign-ins and IAM changes).

## Prerequisites

- OpenTofu 1.11 or newer.
- An SSO session for the Administrator role: `aws sso login --profile randomify-prod-admin`, then `export AWS_PROFILE=randomify-prod-admin`.

## Apply order

Run `tofu init` and `tofu apply` in each root, in this order. `infra/jobs` also needs the three variables under "Applying the jobs root".

1. `infra/bootstrap` creates the state bucket and its KMS key. It keeps local state, which holds no secrets and is gitignored.
2. `infra/jobs` stores its state in that bucket, encrypted client-side with the same key.

The bootstrap state stays local and is not backed up. If it is lost, run `tofu import` for the bucket, its versioning, encryption, ownership, public access block and policy resources, the key and the alias, then `tofu plan` to confirm nothing changes. I'm not migrating it into its own bucket, because the root changes rarely and a circular backend is harder to recover than a few imports.

## Applying the jobs root

- `image_digest` is the `sha256:` digest of an image in the ECR repository. It has no default, and it only seeds each environment's image on the first apply; after that, each deploy rolls its release image out to the jobs.
- `alert_email` receives the alerts. Pass it with `-var` or a gitignored `*.tfvars` file, never commit it. SNS emails a confirmation link once; the subscription stays pending until you click it.
- `enabled_jobs` is the set of job keys whose schedules run, for example `-var 'enabled_jobs=["production-thumbs"]'`. Every schedule is created disabled, so cutover enables one job at a time.

## Setting a secret

Applying creates every SecureString parameter with a placeholder. Set the real value out of band, once per parameter; for a role's `database-url` run `bin/rotate-neon-role <environment> <role>` with `NEON_API_KEY` and `NEON_PROJECT_ID` set instead, and use this for the others, `owner/database-url` included. The value is read without echo and without a trailing newline, so it stays out of shell history and the process list:

```sh
read -rs VALUE && printf %s "$VALUE" | aws ssm put-parameter --overwrite --type SecureString \
  --name /randomify/production/resolve/healthcheck-url \
  --key-id alias/randomify-jobs \
  --value file:///dev/stdin; unset VALUE
```

Names follow `/randomify/<environment>/<job>/<healthcheck-url|ntfy-topic>` and `/randomify/<environment>/<role>/database-url`, where the role is the job's own, or each of refresh, resolve, weights and thumbs for a load. `tofu output secret_parameter_names` lists them; it leaves out `/randomify/<environment>/owner/database-url`, which migrate reads.

## DNS firewall

The catch-all rule starts as ALERT, so names outside the allow list are logged to `/randomify/jobs/dns-queries` and still resolve. After a few job runs, read that log group. When it shows nothing unexpected, set `dns_catch_all_action = "BLOCK"` and apply.

## Suspected compromise

Steps 1 and 2 stop anything a leaked credential could use; do them first, in order. The commands assume bash or zsh with `AWS_PROFILE=randomify-prod-admin`.

1. Lock out every role that starts tasks or deploys. An inline deny also stops sessions already issued, and blocks schedules, the production chain and deploys until step 7. Scheduled runs are dropped silently while the scheduler role is locked, since it also writes the dead-letter queues, and each policy change raises an expected IAM change alert:

   ```sh
   for r in randomify-job-scheduler randomify-production-pipeline randomify-github-push \
     randomify-github-migrate-dev randomify-github-migrate-staging randomify-github-migrate-production; do
     aws iam put-role-policy --role-name "$r" --policy-name incident-lockout \
       --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Deny","Action":"*","Resource":"*"}]}'
   done
   ```

   Revoke the repository's `CLOUDFLARE_API_TOKEN` and `RELEASE_PLEASE_TOKEN` at their source.

2. Stop what is already running, the production chain first so it can't start its next job:

   ```sh
   sm=arn:aws:states:us-west-2:559650868504:stateMachine:randomify-production-pipeline
   for e in $(aws stepfunctions list-executions --state-machine-arn "$sm" --status-filter RUNNING \
     --query 'executions[].executionArn' --output text); do
     aws stepfunctions stop-execution --execution-arn "$e" >/dev/null
   done
   for t in $(aws ecs list-tasks --cluster randomify-jobs --query taskArns --output text); do
     aws ecs stop-task --cluster randomify-jobs --task "$t" --reason incident >/dev/null
   done
   ```

3. Rotate every Neon password. This needs a built pipeline (`pnpm --filter @randomify/pipeline build`), `NEON_API_KEY` from the Keychain item `randomify-neon-api`, and `NEON_PROJECT_ID`. For each environment, run `bin/rotate-neon-role <environment> <role>` for refresh, resolve, weights and thumbs, then `bin/rotate-neon-role <environment> api --out <new file>` and the Hyperdrive update it prints straight away, since the old API password stops working at once. The script reads the owner URL from `data/musicbrainz/<environment>.env`, so reset `neondb_owner` in the Neon console last, put the new URL on that file's `DATABASE_URL=` line, and write it to SSM:

   ```sh
   read -rs VALUE && printf %s "$VALUE" | aws ssm put-parameter --overwrite --type SecureString \
     --name /randomify/<environment>/owner/database-url \
     --key-id alias/randomify-jobs \
     --value file:///dev/stdin; unset VALUE
   ```

   Replace the Neon API key itself after that.

4. Find out what happened. GuardDuty findings and the organization CloudTrail live in the log-archive account (`--profile randomify-logs-readonly`); the trail writes to `randomify-org-cloudtrail-341341094082-us-west-2-an`. VPC flow logs are in `randomify-jobs-flow-logs-559650868504-us-west-2`, and DNS queries in `/randomify/jobs/dns-queries`.

5. Look for what a leaked deploy role could leave behind. It can register task definitions and write `/randomify/<environment>/pipeline-image`, every job runs its family's latest revision, and the next deploy copies that revision with only the image swapped. Deregister every revision registered since the event that no deploy or apply of yours made, and check the image parameter and the ECR images pushed since then. This lists every active revision with who registered it and when:

   ```sh
   for f in $(aws ecs list-task-definition-families --family-prefix randomify- --status ACTIVE \
     --query families --output text); do
     for d in $(aws ecs list-task-definitions --family-prefix "$f" --query taskDefinitionArns --output text); do
       aws ecs describe-task-definition --task-definition "$d" \
         --query '[taskDefinition.taskDefinitionArn,taskDefinition.registeredAt,taskDefinition.registeredBy]' --output text
     done
   done
   ```

6. If data changed, restore the affected Neon branch to a time before the event. Neon keeps seven days of history.

7. Recover. Store new Cloudflare and release-please tokens as repository secrets, and make sure every environment's `owner/database-url` holds the password from step 3, or the release's migrate fails. Delete the lockout from the four GitHub roles with `aws iam delete-role-policy --role-name <role> --policy-name incident-lockout`, release from a commit you've reviewed so each environment gets fresh revisions, then wait two hours for queued schedule retries to expire before deleting it from `randomify-job-scheduler` and `randomify-production-pipeline`.
