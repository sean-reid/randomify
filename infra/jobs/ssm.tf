resource "aws_ssm_parameter" "secret" {
  for_each = local.secrets

  name   = each.value.name
  type   = "SecureString"
  key_id = aws_kms_key.jobs.arn
  value  = "set-out-of-band"

  lifecycle {
    ignore_changes = [value]
  }
}
