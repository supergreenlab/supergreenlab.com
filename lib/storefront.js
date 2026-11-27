/*
 * Copyright (C) 2019  SuperGreenLab <towelie@supergreenlab.com>
 * Author: Constantin Clauzel <constantin.clauzel@gmail.com>
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

import axios from 'axios'

export const API_VERSION = '2026-10'

// Fetch the actual lines as well as the URL: Shopify can adjust a cart for stock.
const cartFields = `
  id
  checkoutUrl
  discountCodes { code applicable }
  lines(first: 250) {
    nodes { quantity merchandise { ... on ProductVariant { id } } }
    pageInfo { hasNextPage }
  }
`

export class CheckoutError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CheckoutError'
  }
}

export const checkoutErrorMessage = error => error instanceof CheckoutError
  ? error.message
  : 'We could not connect to checkout. Your items are still in your cart. Please try again.'

const request = async (shopify, query, variables) => {
  if (!shopify || !shopify.domain || !shopify.token) {
    throw new CheckoutError('Checkout is unavailable for this store. Please contact us.')
  }
  let response
  try {
    response = await axios({
      method: 'post',
      url: `https://${shopify.domain}/api/${API_VERSION}/graphql.json`,
      data: { query, variables },
      timeout: 20000,
      headers: { 'X-Shopify-Storefront-Access-Token': shopify.token },
    })
  } catch (error) {
    throw new CheckoutError('We could not connect to checkout. Your items are still in your cart. Please try again.')
  }
  // GraphQL failures commonly arrive with HTTP 200. They must never count as a missing cart.
  const body = response.data
  if (!body || (body.errors && body.errors.length) || !body.data) {
    throw new CheckoutError('Shopify could not prepare checkout. Your items are still in your cart. Please try again or contact us.')
  }
  return body.data
}

const formatUserError = (error, lines) => {
  const path = error.field || []
  const index = path.indexOf('lines')
  const line = index === -1 ? null : lines[Number(path[index + 1])]
  const label = line ? line.title : path.includes('discountCodes') ? 'Promo code' : 'Checkout'
  return `${label}: ${error.message}`
}

export const createCart = async (shopify, lines, promocode = '') => {
  if (!lines.length || lines.length > 250 || lines.some(line => !line.merchandiseId || !Number.isInteger(line.n) || line.n < 1)) {
    throw new CheckoutError('Please check the products and quantities in your cart before continuing.')
  }
  const data = await request(shopify, `mutation CreateCart($input: CartInput!) {
    cartCreate(input: $input) {
      cart { ${cartFields} }
      userErrors { code field message }
      warnings { code message target }
    }
  }`, {
    input: {
      lines: lines.map(line => ({ merchandiseId: line.merchandiseId, quantity: line.n })),
      discountCodes: promocode ? [promocode] : [],
    },
  })
  const result = data.cartCreate
  if (!result) throw new CheckoutError('Shopify did not return a checkout. Please try again.')
  if (result.userErrors && result.userErrors.length) {
    if (promocode && result.userErrors.every(error => (error.field || []).includes('discountCodes'))) {
      return createCart(shopify, lines)
    }
    throw new CheckoutError(result.userErrors.map(error => formatUserError(error, lines)).join(' '))
  }
  const warnings = result.warnings || []
  const discountWarning = warning => (warning.code || '').startsWith('DISCOUNT_')
  const blockingWarnings = warnings.filter(warning => !discountWarning(warning))
  if (blockingWarnings.length) {
    throw new CheckoutError(blockingWarnings.map(warning => warning.message).join(' ') + ' Please review your cart before continuing.')
  }
  validateCart(result.cart, lines)
  // Retry once without the rejected code. A fresh cart ensures it cannot become
  // active later when the buyer enters their address in Shopify.
  if (promocode && (warnings.some(discountWarning) || hasInapplicableDiscount(result.cart))) {
    return createCart(shopify, lines)
  }
  return result.cart
}

export const getCart = async (shopify, id) => {
  const data = await request(shopify, `query GetCart($id: ID!) {
    cart(id: $id) { ${cartFields} }
  }`, { id })
  if (!Object.prototype.hasOwnProperty.call(data, 'cart') || data.cart === undefined) {
    throw new CheckoutError('Shopify did not return the cart. Please try again.')
  }
  return data.cart
}

export const hasInapplicableDiscount = cart => (cart.discountCodes || []).some(discount => !discount.applicable)

export const validateCart = (cart, lines) => {
  if (!cart || !cart.id || !cart.checkoutUrl || !cart.lines || !Array.isArray(cart.lines.nodes) || !cart.lines.pageInfo) {
    throw new CheckoutError('Shopify did not return a complete checkout. Please try again.')
  }
  const expected = new Map()
  lines.forEach(line => expected.set(line.merchandiseId, (expected.get(line.merchandiseId) || 0) + line.n))
  const actual = new Map()
  cart.lines.nodes.forEach(line => {
    const id = line.merchandise && line.merchandise.id
    actual.set(id, (actual.get(id) || 0) + line.quantity)
  })
  const changed = lines.filter(line => expected.get(line.merchandiseId) !== actual.get(line.merchandiseId))
  if (cart.lines.pageInfo.hasNextPage || changed.length || expected.size !== actual.size) {
    const details = changed.map(line => `${line.title}: Shopify has ${actual.get(line.merchandiseId) || 0}, your cart has ${expected.get(line.merchandiseId)}`).join('; ')
    throw new CheckoutError(`Shopify changed the available products or quantities.${details ? ` ${details}.` : ''} Please review your cart and adjust the quantities before continuing.`)
  }
}
