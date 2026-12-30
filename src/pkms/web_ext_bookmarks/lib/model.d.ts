import type { RouteId } from "./routes.js";

export interface Post {
  id: string;
  handle: string;
  name: string;
  text: string;
  quote: string;
  links: string[];
  sites: string[];
  media: string[];
  media_type: "" | "image" | "video";
  created_at: string | null;
}

export interface Example {
  post: Post;
  route: RouteId;
}

export interface Model {
  weights: Map<string, number[]>;
  counts: Map<string, number[]>;
  totals: number[];
  choices: number;
}

export interface Guess {
  route: RouteId;
  confidence: number;
  why: string;
  sure: boolean;
}

export const MIN_CHOICES: number;

export const SURE_AT: number;

export function train(examples: Example[]): Model;

export function predict(model: Model, post: Post): Guess;
