# Infrastructure

OpenTofu for the AWS side of the pipeline jobs, in account 559650868504, region us-west-2.

## Prerequisites

- OpenTofu 1.11 or newer.
- An SSO session for the Administrator role: `aws sso login --profile randomify-prod-admin`, then `export AWS_PROFILE=randomify-prod-admin`.

## Apply order

Run `tofu init` and `tofu apply` in each root, in this order.

1. `infra/bootstrap` creates the state bucket and its KMS key. It keeps local state, which holds no secrets and is gitignored.
2. `infra/jobs` stores its state in that bucket, encrypted client-side with the same key.

## Setting a secret

Applying creates every SecureString parameter with a placeholder. Set the real value out of band, once per parameter:

```sh
aws ssm put-parameter --overwrite --type SecureString \
  --name /randomify/production/resolve/database-url \
  --key-id alias/randomify-jobs \
  --value file:///dev/stdin
```

Paste the value, then press Ctrl-D, so it never lands in shell history or the process list.

Names follow `/randomify/<environment>/<job>/<database-url|healthcheck-url|ntfy-topic>`. `tofu output secret_parameter_names` lists them.
