import type { Product } from "../types/domain.types";

type ProductIdentity = Pick<Product, "code" | "kiotCode" | "unit">;

export function productKiotCode(product: ProductIdentity) {
  return product.kiotCode || product.code;
}

export function matchesKiotProduct(product: ProductIdentity, remote: Record<string, unknown>) {
  return remote.code === productKiotCode(product) && remote.unit === product.unit;
}
