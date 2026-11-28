// Which Supabase project Cloud Sync talks to. Both values are safe to publish:
// the anon key only identifies the project (see supabase-setup.sql).
//
// Fill these in once (Supabase > Project Settings > API) and every device has
// them filled in already. Left blank, type the Project URL and key (and the Sync ID)
// in the Cloud Sync menu on each device.
window.CLOUD_CONFIG = {
  url: '',      // e.g. 'https://abcdefgh.supabase.co'
  anonKey: ''   // the "anon public" key
};
