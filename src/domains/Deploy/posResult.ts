export type TPosResult =
    | { readonly success: true }
    | { readonly success: false; readonly reason?: string };
