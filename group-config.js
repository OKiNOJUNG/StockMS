/*!
 * StockMS Group Configuration — กลุ่มสุราบางยี่ขัน
 * Preserves 100% compatibility with existing live database, sessions, and caches.
 */
(function () {
    'use strict';
    window.__STOCKMS_GROUP_CONFIG__ = {
        groupId: 'bangyikhan',
        groupName: 'กลุ่มสุราบางยี่ขัน',
        shortName: 'บางยี่ขัน',
        storageNamespace: '',
        hashPepper: 'stockms-ac899',
        defaultFactoryId: 'ms-ssd',
        expectedFactories: 5,
        archiveKeepMonths: 36,
        cloud: {
            xorKey: 0x5A,
            apiKeyCipherBytes: [
                27, 19, 32, 59, 9, 35, 25, 50, 16, 99, 46, 111, 11,
                27, 53, 57, 63, 21, 2, 9, 22, 59, 44, 44, 107, 109,
                108, 31, 98, 106, 34, 32, 108, 17, 49, 8, 30, 54, 106
            ],
            authDomain: 'stockms-ac899.firebaseapp.com',
            projectId: 'stockms-ac899',
            storageBucket: 'stockms-ac899.firebasestorage.app',
            messagingSenderId: '727425550592',
            appId: '1:727425550592:web:58b1f4f6c593678d6e4be5'
        },
        seedUsers: [
            { username: 'admin', plain: 'admin321', role: 'admin', displayName: 'ผู้ดูแลระบบกลาง (Admin)' },
            { username: 'ms.bkd', plain: 'msbkd', role: 'manager', displayName: 'ผู้จัดการกลุ่มสุราบางยี่ขัน' },
            { username: 'ms-ssd', plain: 'msssd', role: 'factory', displayName: 'โรงงาน MS-SSD' },
            { username: 'ms-kkd', plain: 'mskkd', role: 'factory', displayName: 'โรงงาน MS-KKD' },
            { username: 'ms-amd', plain: 'msamd', role: 'factory', displayName: 'โรงงาน MS-AMD' },
            { username: 'ms-ttd', plain: 'msttd', role: 'factory', displayName: 'โรงงาน MS-TTD' }
        ]
    };
})();
