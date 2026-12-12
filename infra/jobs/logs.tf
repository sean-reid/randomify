resource "aws_cloudwatch_log_group" "job" {
  for_each = local.jobs

  name              = "${local.log_group_prefix}/${each.value.environment}/${each.value.job}"
  retention_in_days = 30
  kms_key_id        = aws_kms_key.jobs.arn
}
