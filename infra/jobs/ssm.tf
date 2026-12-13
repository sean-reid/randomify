resource "aws_ssm_parameter" "secret" {
  for_each = local.secrets

  name   = each.value.name
  type   = "SecureString"
  key_id = aws_kms_key.jobs.arn
  value  = "set-out-of-band"

  # bin/rotate-neon-role writes the value with the key's alias, which AWS then reports as key_id.
  lifecycle {
    ignore_changes = [value, key_id]
  }
}
