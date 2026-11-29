/** Fixed, private endpoint provisioned by the networkless development runner. */
export const verificationPostgres = {
  uri: "postgresql://rainver_verification@127.0.0.1:55432/postgres",
  marker: "/tmp/rainver-verification-postgres.ready",
};
