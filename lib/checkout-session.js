// A new identity protects removed/re-added items and quantities reduced since
// checkout. Increases keep their identity so only the submitted units are removed.
export const newCartKey = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

export const checkoutSnapshot = cart => cart.map(line => ({
  product: line.product.id,
  sellingPoint: line.sellingPoint.id,
  cartKey: line.cartKey,
  merchandiseId: line.sellingPoint.params?.shopify?.shopifyid
    ? `gid://shopify/ProductVariant/${line.sellingPoint.params.shopify.shopifyid}` : null,
  title: line.product.name || line.sellingPoint.slug || 'Product',
  n: line.n,
}))

export const sameCheckout = (reference, snapshot, promocode) => {
  if (!reference || reference.promocode !== promocode || reference.items.length !== snapshot.length) return false
  return snapshot.every(item => reference.items.some(previous =>
    previous.product === item.product && previous.sellingPoint === item.sellingPoint &&
    previous.cartKey === item.cartKey && previous.merchandiseId === item.merchandiseId && previous.n === item.n
  ))
}

export const removeCheckoutItems = (cart, snapshot) => cart.reduce((remaining, line) => {
  const submitted = snapshot.find(item => item.cartKey && item.cartKey === line.cartKey &&
    item.sellingPoint === line.sellingPoint && item.product === line.product)
  if (!submitted || line.n < submitted.n) {
    remaining.push(line)
  } else if (line.n > submitted.n) {
    remaining.push({ ...line, n: line.n - submitted.n, cartKey: newCartKey() })
  }
  return remaining
}, [])
