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

Applying creates every SecureString parameter with a placeholder. Set the real value out of band, once per parameter; for `database-url` run `bin/rotate-neon-role <environment> <role>` with `NEON_API_KEY` and `NEON_PROJECT_ID` set instead, and use this for the others. The value is read without echo and without a trailing newline, so it stays out of shell history and the process list:

```sh
read -rs VALUE && printf %s "$VALUE" | aws ssm put-parameter --overwrite --type SecureString \
  --name /randomify/production/resolve/healthcheck-url \
  --key-id alias/randomify-jobs \
  --value file:///dev/stdin; unset VALUE
```

Names follow `/randomify/<environment>/<job>/<healthcheck-url|ntfy-topic>` and `/randomify/<environment>/<role>/database-url`, where the role is the job's own, or each of refresh, resolve, weights and thumbs for a load. `tofu output secret_parameter_names` lists them.

## DNS firewall

The catch-all rule starts as ALERT, so names outside the allow list are logged to `/randomify/jobs/dns-queries` and still resolve. After a few job runs, read that log group. When it shows nothing unexpected, set `dns_catch_all_action = "BLOCK"` and apply.

## Suspected compromise

Work in this order: the first two steps take a minute and stop anything new from running, the rest can follow.

1. Stop the jobs. Apply with no schedules enabled, then stop whatever is still running:

   ```sh
   tofu apply -var-file=<tfvars> -var image_digest=<digest> -var 'enabled_jobs=[]'
   for t in $(aws ecs list-tasks --cluster randomify-jobs --query taskArns --output text); do
     aws ecs stop-task --cluster randomify-jobs --task "$t" --reason incident >/dev/null
   done
   ```

2. Lock out GitHub. An inline deny on each GitHub role also stops sessions already issued:

   ```sh
   for r in randomify-github-push randomify-github-migrate-{dev,staging,production}; do
     aws iam put-role-policy --role-name "$r" --policy-name incident-lockout \
       --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Deny","Action":"*","Resource":"*"}]}'
   done
   ```

   Then revoke the repository's `CLOUDFLARE_API_TOKEN` and `RELEASE_PLEASE_TOKEN` at their source.

3. Rotate every Neon password. For each environment, run `bin/rotate-neon-role <environment> <role>` for refresh, resolve, weights and thumbs, and `bin/rotate-neon-role <environment> api --out <file>` followed by the Hyperdrive update it prints. Reset `neondb_owner` in the Neon console, then write the new URL to `/randomify/<environment>/owner/database-url` as under "Setting a secret" and to `data/musicbrainz/<environment>.env`. Replace the Neon API key in the Keychain item `randomify-neon-api` last.

4. Find out what happened. GuardDuty findings and the organization CloudTrail live in the log-archive account (`--profile randomify-logs-readonly`); the trail writes to `randomify-org-cloudtrail-341341094082-us-west-2-an`. VPC flow logs are in `randomify-jobs-flow-logs-559650868504-us-west-2`, and DNS queries in `/randomify/jobs/dns-queries`.

5. If data changed, restore the affected Neon branch to a time before the event. Neon keeps seven days of history.

6. Recover. Delete each `incident-lockout` policy with `aws iam delete-role-policy`, release from a commit you've reviewed so the deploy rolls a fresh image out to the jobs, then apply with the usual `enabled_jobs`.
