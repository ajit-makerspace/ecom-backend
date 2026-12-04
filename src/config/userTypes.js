// Role & User Type Definitions for Role-Based Access Control (RBAC)
export const USER_TYPES = {
  1: 'SUPER_ADMIN',
  4: '3D',
  5: 'STAFF',
  6: 'LOGISTICS',
};

export const USER_TYPE_CODES = {
  SUPER_ADMIN: 1,
  '3D': 4,
  STAFF: 5,
  LOGISTICS: 6,
};

// Admin-panel user types that may be created through the admin user APIs
export const ADMIN_USER_TYPE_CODES = [1, 4, 5, 6];

export const ROLE_PERMISSIONS = {
  1: [
    'manage_users',
    'manage_categories',
    'manage_subcategories',
    'manage_products',
    'manage_orders',
    'view_analytics',
    'manage_settings',
    'manage_prototype_services',
  ],
  4: ['view_prototype_services', 'manage_prototype_services'],
  5: [
    'view_categories',
    'manage_categories',
    'manage_subcategories',
    'view_products',
    'manage_products',
    'view_marketing',
    'manage_marketing',
    'manage_banners',
    'manage_competitions',
    'manage_showcases',
  ],
  // Logistics staff: packing + handover only. Cannot confirm delivery, manage staff or settings.
  6: ['view_logistics_orders', 'manage_packing', 'create_shipments', 'manage_handover'],
};

export default {
  USER_TYPES,
  USER_TYPE_CODES,
  ADMIN_USER_TYPE_CODES,
  ROLE_PERMISSIONS,
};
