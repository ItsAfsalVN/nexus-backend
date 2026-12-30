CREATE TABLE IF NOT EXISTS company_tenants (
  company_id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL UNIQUE,
  FOREIGN KEY (company_id) REFERENCES companies(id)
);
