// Retire the previous app cache without touching other sites on this origin.
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(caches.delete('tvbrain-v1').then(()=>self.registration.unregister())));
