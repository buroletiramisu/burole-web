# Efecto café (Coffee Pour Menu)

Fuente del efecto de la sección "Maridaje". Original: Coffee Pour Menu de Aakash Mehra (21st.dev), adaptado: sin motion, colores Burolé, textos en español.
El sitio carga el bundle ya compilado (`/assets/js/cafe-pour.js` + `.css`) recién cuando la sección se acerca a la pantalla.

Recompilar (desde esta carpeta, con preact, esbuild y tailwindcss@3 instalados):

    npx tailwindcss -c tailwind.config.js -i in.css -o ../../assets/js/cafe-pour.css --minify
    npx esbuild main.tsx --bundle --minify --format=iife --jsx=automatic --jsx-import-source=preact --alias:react=preact/compat --alias:react-dom=preact/compat --target=es2019 --outfile=../../assets/js/cafe-pour.js
