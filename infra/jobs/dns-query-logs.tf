resource "aws_cloudwatch_log_group" "dns_queries" {
  name              = "${local.log_group_prefix}/dns-queries"
  retention_in_days = 30
  kms_key_id        = aws_kms_key.jobs.arn
}

resource "aws_route53_resolver_query_log_config" "jobs" {
  name            = "randomify-jobs"
  destination_arn = aws_cloudwatch_log_group.dns_queries.arn
}

resource "aws_route53_resolver_query_log_config_association" "jobs" {
  resolver_query_log_config_id = aws_route53_resolver_query_log_config.jobs.id
  resource_id                  = aws_vpc.jobs.id
}
