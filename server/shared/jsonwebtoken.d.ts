declare module 'jsonwebtoken' {
  export interface JwtPayload {
    [key: string]: unknown;
    iss?: string;
    sub?: string;
    aud?: string | string[];
    exp?: number;
    nbf?: number;
    iat?: number;
    jti?: string;
  }

  export interface SignOptions {
    expiresIn?: string | number;
    algorithm?: string;
    issuer?: string;
    subject?: string;
    audience?: string | string[];
  }

  export class JsonWebTokenError extends Error {
    name: string;
    message: string;
    inner?: Error;
  }

  export class TokenExpiredError extends JsonWebTokenError {
    expiredAt: Date;
  }

  export class NotBeforeError extends JsonWebTokenError {
    date: Date;
  }

  export function sign(
    payload: string | Buffer | object,
    secretOrPrivateKey: string | Buffer,
    options?: SignOptions,
  ): string;

  export function verify(
    token: string,
    secretOrPublicKey: string | Buffer,
  ): string | JwtPayload;

  export function decode(token: string): string | JwtPayload | null;

  const jwt: {
    sign: typeof sign;
    verify: typeof verify;
    decode: typeof decode;
    JsonWebTokenError: typeof JsonWebTokenError;
    TokenExpiredError: typeof TokenExpiredError;
    NotBeforeError: typeof NotBeforeError;
  };
  export default jwt;
}
