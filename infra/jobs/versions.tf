terraform {
  required_version = ">= 1.11.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }

  backend "s3" {
    bucket       = "randomify-tfstate-559650868504-us-west-2"
    key          = "jobs/terraform.tfstate"
    region       = "us-west-2"
    encrypt      = true
    use_lockfile = true
  }

  encryption {
    key_provider "aws_kms" "state" {
      kms_key_id = "arn:aws:kms:us-west-2:559650868504:alias/randomify-tfstate"
      key_spec   = "AES_256"
      region     = "us-west-2"
    }

    method "aes_gcm" "state" {
      keys = key_provider.aws_kms.state
    }

    state {
      method   = method.aes_gcm.state
      enforced = true
    }

    plan {
      method   = method.aes_gcm.state
      enforced = true
    }
  }
}

provider "aws" {
  region              = local.region
  allowed_account_ids = [local.account_id]

  default_tags {
    tags = {
      project    = "randomify"
      managed-by = "opentofu"
      root       = "jobs"
    }
  }
}

provider "aws" {
  alias               = "us_east_1"
  region              = local.global_region
  allowed_account_ids = [local.account_id]

  default_tags {
    tags = {
      project    = "randomify"
      managed-by = "opentofu"
      root       = "jobs"
    }
  }
}
