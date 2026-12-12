# Infrastructure

OpenTofu for the AWS side of the pipeline jobs, in account 559650868504, region us-west-2.

## Prerequisites

- OpenTofu 1.11 or newer.
- An SSO session for the Administrator role: `aws sso login --profile randomify-prod-admin`, then `export AWS_PROFILE=randomify-prod-admin`.

## Apply order

Run `tofu init` and `tofu apply` in each root, in this order.

1. `infra/bootstrap` creates the state bucket and its KMS key. It keeps local state, which holds no secrets and is gitignored.
2. `infra/jobs` stores its state in that bucket, encrypted client-side with the same key.

The bootstrap state stays local and is not backed up. If it is lost, run `tofu import` for the bucket, its versioning, encryption, ownership, public access block and policy resources, the key and the alias, then `tofu plan` to confirm nothing changes. I'm not migrating it into its own bucket, because the root changes rarely and a circular backend is harder to recover than a few imports.

## Setting a secret

Applying creates every SecureString parameter with a placeholder. Set the real value out of band, once per parameter. The value is read without echo and without a trailing newline, so it stays out of shell history and the process list:

```sh
read -rs VALUE && printf %s "$VALUE" | aws ssm put-parameter --overwrite --type SecureString \
  --name /randomify/production/resolve/database-url \
  --key-id alias/randomify-jobs \
  --value file:///dev/stdin; unset VALUE
```

Names follow `/randomify/<environment>/<job>/<database-url|healthcheck-url|ntfy-topic>`. `tofu output secret_parameter_names` lists them.

## DNS firewall

The catch-all rule starts as ALERT, so names outside the allow list are logged to `/randomify/jobs/dns-queries` and still resolve. After a few job runs, read that log group. When it shows nothing unexpected, set `dns_catch_all_action = "BLOCK"` and apply.
