-- Row-level security for the three tables added after the earlier ones, which did not switch it on
-- themselves. With it on and no policies, Supabase's public (anon and authenticated) roles can
-- neither read nor change anything; the server's own role is not affected. A database that already
-- switched it on automatically is left unchanged.
ALTER TABLE "AccountToken" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SignInChallenge" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RecoveryCode" ENABLE ROW LEVEL SECURITY;
