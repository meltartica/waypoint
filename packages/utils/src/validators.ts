import { z } from "zod";

export const validators = {
  login: z.object({
    email: z.string().email(),
    password: z.string().min(8),
  }),

  register: z.object({
    email: z.string().email(),
    password: z.string().min(8).max(128),
  }),

  chatRequest: z.object({
    model: z.string().min(1),
    messages: z.array(
      z.object({
        role: z.enum(["system", "user", "assistant", "tool"]),
        content: z.string(),
      }),
    ).min(1),
    maxTokens: z.number().int().positive().optional(),
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    stream: z.boolean().optional(),
    stop: z.array(z.string()).optional(),
  }),

  createAccount: z.object({
    provider: z.string().min(1),
    apiKey: z.string().optional(),
    oauthCode: z.string().optional(),
    email: z.string().email().optional(),
    password: z.string().optional(),
    endpoint: z.string().url().optional(),
  }),

  providerId: z.object({
    id: z.string().min(1),
  }),
};
