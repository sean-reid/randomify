locals {
  vpc_cidr = "10.42.0.0/16"
}

data "aws_availability_zones" "available" {
  state = "available"
}

resource "aws_vpc" "jobs" {
  cidr_block           = local.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = { Name = "randomify-jobs" }
}

resource "aws_internet_gateway" "jobs" {
  vpc_id = aws_vpc.jobs.id

  tags = { Name = "randomify-jobs" }
}

resource "aws_subnet" "public" {
  count = 2

  vpc_id                  = aws_vpc.jobs.id
  cidr_block              = cidrsubnet(local.vpc_cidr, 8, count.index)
  availability_zone       = data.aws_availability_zones.available.names[count.index]
  map_public_ip_on_launch = false

  tags = { Name = "randomify-jobs-public-${count.index}" }
}

# Routes are separate resources: GuardDuty adds its own to this table for the Fargate agent.
resource "aws_route_table" "public" {
  vpc_id = aws_vpc.jobs.id

  tags = { Name = "randomify-jobs-public" }
}

resource "aws_route" "internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.jobs.id
}

resource "aws_route_table_association" "public" {
  count = 2

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}
