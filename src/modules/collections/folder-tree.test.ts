import { describe, expect, it } from 'vitest';
import { folderDepth, isSelfOrDescendant, subtreeHeight, type FolderRef } from './folder-tree.js';

// root
// ├── a
// │   └── b
// │       └── c
// └── d
const folders: FolderRef[] = [
  { id: 'a', parentFolderId: null },
  { id: 'b', parentFolderId: 'a' },
  { id: 'c', parentFolderId: 'b' },
  { id: 'd', parentFolderId: null },
];

describe('folderDepth', () => {
  it('counts a top-level folder as depth 1', () => {
    expect(folderDepth(folders, 'a')).toBe(1);
    expect(folderDepth(folders, 'd')).toBe(1);
  });
  it('counts nesting levels', () => {
    expect(folderDepth(folders, 'b')).toBe(2);
    expect(folderDepth(folders, 'c')).toBe(3);
  });
  it('returns 0 for an unknown folder', () => {
    expect(folderDepth(folders, 'nope')).toBe(0);
  });
  it('treats a corrupted loop as infinitely deep instead of hanging', () => {
    const loop: FolderRef[] = [
      { id: 'x', parentFolderId: 'y' },
      { id: 'y', parentFolderId: 'x' },
    ];
    expect(folderDepth(loop, 'x')).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('subtreeHeight', () => {
  it('is 1 for a leaf', () => {
    expect(subtreeHeight(folders, 'c')).toBe(1);
    expect(subtreeHeight(folders, 'd')).toBe(1);
  });
  it('counts the deepest branch including the folder itself', () => {
    expect(subtreeHeight(folders, 'a')).toBe(3);
    expect(subtreeHeight(folders, 'b')).toBe(2);
  });
});

describe('isSelfOrDescendant', () => {
  it('is true for the folder itself', () => {
    expect(isSelfOrDescendant(folders, 'a', 'a')).toBe(true);
  });
  it('is true for any descendant, however deep', () => {
    expect(isSelfOrDescendant(folders, 'a', 'b')).toBe(true);
    expect(isSelfOrDescendant(folders, 'a', 'c')).toBe(true);
  });
  it('is false for an ancestor or an unrelated folder', () => {
    expect(isSelfOrDescendant(folders, 'b', 'a')).toBe(false);
    expect(isSelfOrDescendant(folders, 'a', 'd')).toBe(false);
  });
});
