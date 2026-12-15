module.exports = {
  apps: [{
    name: 'arulzxd-pay',
    script: 'api/index.js',
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    watch: false,
    max_memory_restart: '600M',
    env: {
      NODE_ENV: 'production',
      PAYMENT_SCAN_INTERVAL_MS: '5000'
    }
  }]
};
