locals {
  dump_cache_bucket = "randomify-dump-cache-${local.account_id}-${local.region}"
  scratch_jobs      = { for key, job in local.jobs : key => job if job.scratch }
}

# Extracted MusicBrainz tables, written by the first refresh of each dump and read by the rest.
resource "aws_s3_bucket" "dump_cache" {
  bucket = local.dump_cache_bucket
}

resource "aws_s3_bucket_public_access_block" "dump_cache" {
  bucket                  = aws_s3_bucket.dump_cache.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "dump_cache" {
  bucket = aws_s3_bucket.dump_cache.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "dump_cache" {
  bucket = aws_s3_bucket.dump_cache.id

  rule {
    bucket_key_enabled = true

    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.jobs.arn
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "dump_cache" {
  bucket = aws_s3_bucket.dump_cache.id

  rule {
    id     = "expire"
    status = "Enabled"

    filter {}

    expiration {
      days = 14
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

data "aws_iam_policy_document" "dump_cache_bucket" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.dump_cache.arn, "${aws_s3_bucket.dump_cache.arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "dump_cache" {
  bucket = aws_s3_bucket.dump_cache.id
  policy = data.aws_iam_policy_document.dump_cache_bucket.json
}

# S3 traffic stays on the AWS network instead of the internet gateway.
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.jobs.id
  service_name      = "com.amazonaws.${local.region}.s3"
  vpc_endpoint_type = "Gateway"

  tags = { Name = "randomify-jobs-s3" }
}

resource "aws_vpc_endpoint_route_table_association" "s3" {
  vpc_endpoint_id = aws_vpc_endpoint.s3.id
  route_table_id  = aws_route_table.public.id
}

data "aws_iam_policy_document" "dump_cache_access" {
  statement {
    sid       = "ListForMisses"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.dump_cache.arn]
  }

  statement {
    sid       = "ReadWriteTables"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload"]
    resources = ["${aws_s3_bucket.dump_cache.arn}/*"]
  }

  statement {
    sid       = "EncryptTables"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.jobs.arn]

    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["s3.${local.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "task" {
  for_each = local.scratch_jobs

  name               = "randomify-${each.key}-task"
  assume_role_policy = data.aws_iam_policy_document.task_trust.json
}

resource "aws_iam_role_policy" "task" {
  for_each = local.scratch_jobs

  name   = "dump-cache"
  role   = aws_iam_role.task[each.key].id
  policy = data.aws_iam_policy_document.dump_cache_access.json
}
