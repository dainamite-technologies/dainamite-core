// demo_puffin has no admin (backend) pages; its only APIs are the public
// storefront calculator routes (`api/cloud-pricing-calculator/*`,
// requireAuth: false), hence no ACL features. Permissions for the Puffin
// tenant's admin users are inherited from cpq.acl.

export const features: string[] = []

export default features
