CREATE TABLE IF NOT EXISTS company_onboarding_credentials (
  company_id CHAR(36) PRIMARY KEY,
  revision CHAR(36) NOT NULL,
  encrypted_credentials BLOB NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  FOREIGN KEY (company_id) REFERENCES company_onboarding_requests(company_id)
);
