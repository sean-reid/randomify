locals {
  endpoint_suffix = "${local.region}.amazonaws.com"

  # The GuardDuty agent sidecar image is hosted in an AWS-owned ECR account.
  guardduty_agent_account = "733349766148"

  # Every task pulls the pipeline image and the GuardDuty agent sidecar.
  task_image_repositories = [
    aws_ecr_repository.pipeline.arn,
    "arn:aws:ecr:${local.region}:${local.guardduty_agent_account}:repository/aws-guardduty-agent-fargate",
  ]

  allowed_domains = [
    "data.metabrainz.org",
    "api.deezer.com",
    "*.dzcdn.net",
    "hc-ping.com",
    "ntfy.sh",
    "*.us-west-2.aws.neon.tech",
    "api.ecr.${local.endpoint_suffix}",
    "${local.account_id}.dkr.ecr.${local.endpoint_suffix}",
    "${local.guardduty_agent_account}.dkr.ecr.${local.endpoint_suffix}",
    "prod-${local.region}-starport-layer-bucket.s3.${local.endpoint_suffix}",
    "logs.${local.endpoint_suffix}",
    "ssm.${local.endpoint_suffix}",
    "guardduty-data.${local.endpoint_suffix}",
    "${local.dump_cache_bucket}.s3.${local.endpoint_suffix}",
  ]
}

resource "aws_route53_resolver_firewall_domain_list" "allowed" {
  name    = "randomify-jobs-allowed"
  domains = [for d in local.allowed_domains : "${d}."]
}

resource "aws_route53_resolver_firewall_domain_list" "everything" {
  name    = "randomify-jobs-everything"
  domains = ["*."]
}

resource "aws_route53_resolver_firewall_rule_group" "jobs" {
  name = "randomify-jobs"
}

resource "aws_route53_resolver_firewall_rule" "allow" {
  name   = "allow-listed"
  action = "ALLOW"

  firewall_domain_redirection_action = "TRUST_REDIRECTION_DOMAIN"
  firewall_domain_list_id            = aws_route53_resolver_firewall_domain_list.allowed.id
  firewall_rule_group_id             = aws_route53_resolver_firewall_rule_group.jobs.id
  priority                           = 100
}

resource "aws_route53_resolver_firewall_rule" "block" {
  name                    = "block-the-rest"
  action                  = var.dns_catch_all_action
  block_response          = var.dns_catch_all_action == "BLOCK" ? "NXDOMAIN" : null
  firewall_domain_list_id = aws_route53_resolver_firewall_domain_list.everything.id
  firewall_rule_group_id  = aws_route53_resolver_firewall_rule_group.jobs.id
  priority                = 200
}

resource "aws_route53_resolver_firewall_rule_group_association" "jobs" {
  name                   = "randomify-jobs"
  firewall_rule_group_id = aws_route53_resolver_firewall_rule_group.jobs.id
  vpc_id                 = aws_vpc.jobs.id
  priority               = 101
}

resource "aws_route53_resolver_firewall_config" "jobs" {
  resource_id        = aws_vpc.jobs.id
  firewall_fail_open = "DISABLED"
}
