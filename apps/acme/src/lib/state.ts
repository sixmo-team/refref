/**
 * In-memory state management for ACME test application
 * Stores users and sessions without a database
 */

export interface User {
  refref?: { projectId: string; programId: string; participantId: string };
  id: string;
  email: string;
  password: string; // In production, this would be hashed
  name: string;
  createdAt: Date;
}

export interface Session {
  id: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
}

// Next can load separate route bundles in the same demo process.
const store = globalThis as typeof globalThis & {
  acmeUsers?: Map<string, User>;
  acmeSessions?: Map<string, Session>;
  acmeEmailIndex?: Map<string, string>;
};
const users = (store.acmeUsers ??= new Map<string, User>());
const sessions = (store.acmeSessions ??= new Map<string, Session>());
const emailToUserId = (store.acmeEmailIndex ??= new Map<string, string>());

// User management
export function createUser(
  email: string,
  password: string,
  name: string,
): User {
  // Check if user already exists
  if (emailToUserId.has(email.toLowerCase())) {
    throw new Error("User with this email already exists");
  }

  const user: User = {
    id: crypto.randomUUID(),
    email,
    password, // NOTE: In production, hash this with bcrypt
    name,
    createdAt: new Date(),
  };

  users.set(user.id, user);
  emailToUserId.set(email.toLowerCase(), user.id);

  return user;
}

export function getUserByEmail(email: string): User | undefined {
  const userId = emailToUserId.get(email.toLowerCase());
  if (!userId) return undefined;
  return users.get(userId);
}

export function getUserById(id: string): User | undefined {
  return users.get(id);
}

export function verifyPassword(user: User, password: string): boolean {
  // NOTE: In production, use bcrypt.compare()
  return user.password === password;
}

// Session management
export function createSession(userId: string): Session {
  const session: Session = {
    id: crypto.randomUUID(),
    userId,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours
  };

  sessions.set(session.id, session);
  return session;
}

export function getSession(sessionId: string): Session | undefined {
  const session = sessions.get(sessionId);

  // Check if session is expired
  if (session && session.expiresAt.getTime() <= Date.now()) {
    sessions.delete(sessionId);
    return undefined;
  }

  return session;
}

export function deleteSession(sessionId: string): void {
  sessions.delete(sessionId);
}

// Debug helper (for testing)
export function clearAllData(): void {
  users.clear();
  sessions.clear();
  emailToUserId.clear();
}
