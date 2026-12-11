import { spritePath } from './transport';

import type { SpriteConfig, UrlSettings } from './wire';

/** what a new Sprite is */
export interface SpriteCreateRequest {
  /** name within the organization, which becomes its hostname */
  name: string;
  /** labels it carries */
  labels?: readonly string[];
  /** who may open its URL */
  urlSettings?: UrlSettings;
  /** resources and idle policy */
  config?: SpriteConfig;
  /** false creates it without starting it; the API defaults to true */
  start?: boolean;
}

/** which Sprites a listing returns */
export interface SpriteListFilter {
  /** names starting with this, filtered by the API */
  prefix?: string;
  /** labels every returned Sprite carries; the API offers no such filter, so it is applied here */
  labels?: readonly string[];
}

/** how a Sprite starts */
export interface SpriteStartOptions {
  /** boot from its files even when warm or suspended; fails on a running Sprite */
  cold?: boolean;
}

/** how a Sprite stops */
export interface SpriteStopOptions {
  /** keep only its files, discarding memory */
  cold?: boolean;
  /** `warm`, `cold`, or `suspend`; not with `cold: true` */
  mode?: 'warm' | 'cold' | 'suspend';
}

/** one file to write on a Sprite */
export interface FileWrite {
  /** absolute guest path */
  path: string;
  /** file contents */
  content: string | Uint8Array;
  /** octal mode; the API defaults to `0644` */
  mode?: string;
  /** create missing directories; the API defaults to true */
  mkdirParents?: boolean;
}

/** a control action on a service */
export type ServiceAction = 'start' | 'stop' | 'restart';

/** a query parameter value; an undefined one is left out */
export type QueryValue = string | number | boolean | undefined;

/**
 * names the API path of one service
 * @param name the Sprite to act on
 * @param service the service to act on
 * @returns the path relative to the API base
 */
export function servicePath(name: string, service: string): string {
  return `${spritePath(name)}/services/${encodeURIComponent(service)}`;
}

/**
 * renders query parameters, leaving out undefined ones
 * @param parameters parameter names and values
 * @returns the query string with its leading `?`
 */
export function query(parameters: Record<string, QueryValue>): string {
  const search = new URLSearchParams(
    Object.entries(parameters).flatMap<[string, string]>(([key, value]) =>
      value === undefined ? [] : [[key, String(value)]],
    ),
  ).toString();

  return `?${search}`;
}
