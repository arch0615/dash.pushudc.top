// Shim replacing the Lovable Cloud auth integration. OAuth flows aren't
// available in this deployment — users sign in with email/password.

type SignInOptions = {
  redirect_uri?: string;
  extraParams?: Record<string, string>;
};

export const lovable = {
  auth: {
    signInWithOAuth: async (
      provider: 'google' | 'apple' | 'microsoft' | 'lovable',
      _opts?: SignInOptions,
    ) => {
      return {
        redirected: false,
        error: new Error(
          `Login com ${provider} não disponível nesta versão. Use email/senha.`,
        ),
      };
    },
  },
};
