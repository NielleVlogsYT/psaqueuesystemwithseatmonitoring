(function () {
    if (localStorage.getItem('psa_dark_mode') === 'enabled') {
        document.documentElement.classList.add('dark-theme');
    }
})();
