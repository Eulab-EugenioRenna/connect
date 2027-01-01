-- Scadenza delle credenziali tecniche: NULL = mai. auto_renew_days = rinnovo automatico a ogni uso.
ALTER TABLE onboarding_presenters ALTER COLUMN expires_at DROP NOT NULL;
ALTER TABLE onboarding_presenters ADD COLUMN auto_renew_days integer CHECK(auto_renew_days BETWEEN 1 AND 366);
ALTER TABLE onboarding_presenters ADD CONSTRAINT onboarding_presenters_rinnovo CHECK(auto_renew_days IS NULL OR expires_at IS NOT NULL);
