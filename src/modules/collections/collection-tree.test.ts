import { describe, expect, it } from 'vitest';
import { buildCollectionTree } from './collection-tree.js';

const collection = { id: 'c1', name: 'Users API', description: null, sortOrder: 0 };

describe('buildCollectionTree', () => {
  it('nests folders and requests and keeps the given order', () => {
    const tree = buildCollectionTree(
      [collection, { id: 'c2', name: 'Empty', description: 'x', sortOrder: 1 }],
      [
        { id: 'f1', collectionId: 'c1', parentFolderId: null, name: 'Auth', sortOrder: 0 },
        { id: 'f2', collectionId: 'c1', parentFolderId: 'f1', name: 'Tokens', sortOrder: 0 },
        { id: 'f3', collectionId: 'c1', parentFolderId: null, name: 'Admin', sortOrder: 1 },
      ],
      [
        { id: 'r1', collectionId: 'c1', folderId: null, name: 'Ping', method: 'GET', sortOrder: 0 },
        {
          id: 'r2',
          collectionId: 'c1',
          folderId: 'f2',
          name: 'Refresh',
          method: 'POST',
          sortOrder: 0,
        },
      ],
    );

    expect(tree).toHaveLength(2);
    expect(tree[0]!.folders.map((f) => f.name)).toEqual(['Auth', 'Admin']);
    expect(tree[0]!.folders[0]!.folders[0]).toMatchObject({ name: 'Tokens' });
    expect(tree[0]!.folders[0]!.folders[0]!.requests.map((r) => r.name)).toEqual(['Refresh']);
    expect(tree[0]!.requests.map((r) => r.name)).toEqual(['Ping']);
    expect(tree[1]).toMatchObject({ name: 'Empty', folders: [], requests: [] });
  });

  it('puts items only under their own collection', () => {
    const tree = buildCollectionTree(
      [collection, { id: 'c2', name: 'Other', description: null, sortOrder: 1 }],
      [{ id: 'f1', collectionId: 'c2', parentFolderId: null, name: 'Mine', sortOrder: 0 }],
      [{ id: 'r1', collectionId: 'c2', folderId: null, name: 'Mine', method: 'GET', sortOrder: 0 }],
    );
    expect(tree[0]).toMatchObject({ folders: [], requests: [] });
    expect(tree[1]!.folders).toHaveLength(1);
    expect(tree[1]!.requests).toHaveLength(1);
  });

  it('does not recurse forever if the data contains a loop', () => {
    const tree = buildCollectionTree(
      [collection],
      [
        { id: 'a', collectionId: 'c1', parentFolderId: 'b', name: 'A', sortOrder: 0 },
        { id: 'b', collectionId: 'c1', parentFolderId: 'a', name: 'B', sortOrder: 0 },
      ],
      [],
    );
    // Neither folder is a root, so neither is shown, and building terminates.
    expect(tree[0]!.folders).toEqual([]);
  });
});
