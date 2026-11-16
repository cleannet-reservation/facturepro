-- À lancer UNE FOIS dans Supabase > SQL Editor, AVANT de déployer le nouveau code.
alter table invoices add column if not exists paid_at date;
alter table invoices add column if not exists payment_method text;
