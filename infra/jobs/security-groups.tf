resource "aws_security_group" "jobs" {
  name        = "randomify-jobs"
  description = "Fargate job tasks: no inbound, HTTPS and Postgres out"
  vpc_id      = aws_vpc.jobs.id

  tags = { Name = "randomify-jobs" }
}

# Neon and the HTTP APIs have no stable address ranges, so egress is open on these two ports.
resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = aws_security_group.jobs.id
  description       = "HTTPS to the job APIs, AWS endpoints and the GuardDuty endpoint"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0" # trivy:ignore:AVD-AWS-0104
}

resource "aws_vpc_security_group_egress_rule" "postgres" {
  security_group_id = aws_security_group.jobs.id
  description       = "Postgres to Neon"
  ip_protocol       = "tcp"
  from_port         = 5432
  to_port           = 5432
  cidr_ipv4         = "0.0.0.0/0" # trivy:ignore:AVD-AWS-0104
}

resource "aws_default_security_group" "default" {
  vpc_id = aws_vpc.jobs.id
}
