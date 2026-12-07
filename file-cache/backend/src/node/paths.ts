/**
 * On-disk layout of one cache node:
 *
 *   <dataDir>/journal.log         append-only index journal
 *   <dataDir>/objects/ab/<id>     committed files (never written in place)
 *   <dataDir>/tmp/<id>.part       fills in progress (all orphans after a crash)
 *   <dataDir>/access.log          one JSON line per served request
 * @module node/paths
 */
import path from 'node:path'

export interface NodePaths {
  root: string
  journal: string
  objects: string
  tmp: string
  accessLog: string
}

export function nodePaths(root: string): NodePaths {
  return {
    root,
    journal: path.join(root, 'journal.log'),
    objects: path.join(root, 'objects'),
    tmp: path.join(root, 'tmp'),
    accessLog: path.join(root, 'access.log'),
  }
}

export function objectPath(paths: NodePaths, id: string): string {
  return path.join(paths.objects, id.slice(0, 2), id)
}

export function tempPath(paths: NodePaths, id: string): string {
  return path.join(paths.tmp, `${id}.part`)
}
