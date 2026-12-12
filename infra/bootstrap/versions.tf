terraform {
  required_version = ">= 1.11.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region              = "us-west-2"
  allowed_account_ids = ["559650868504"]

  default_tags {
    tags = {
      project    = "randomify"
      managed-by = "opentofu"
      root       = "bootstrap"
    }
  }
}
