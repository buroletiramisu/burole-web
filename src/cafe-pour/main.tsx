import { render } from "preact";
import { CoffeePourMenu, type CoffeeItem } from "./coffee-pour-menu";
const items: CoffeeItem[] = [
  { id: "espresso", name: "Espresso", subtitle: "30 ml · intenso", description: "un shot corto con crema dorada, ideal con el Clásico", vessel: "demitasse", layers: [{ type: "espresso", amount: 0.72 }], crema: true },
  { id: "americano", name: "Americano", subtitle: "240 ml · suave", description: "espresso sobre agua caliente", vessel: "glass-mug", layers: [{ type: "water", amount: 0.54 }, { type: "espresso", amount: 0.24 }], crema: true, blend: 0.9 },
  { id: "cappuccino", name: "Cappuccino", subtitle: "180 ml · cremoso", description: "espresso con leche y espuma, como el de la foto con el Pistacho", vessel: "cup", layers: [{ type: "espresso", amount: 0.3 }, { type: "milk", amount: 0.44 }], foam: 0.14, art: "heart" },
  { id: "latte", name: "Latte", subtitle: "300 ml · amable", description: "espresso con mucha leche y microespuma", vessel: "tall-glass", layers: [{ type: "espresso", amount: 0.25 }, { type: "milk", amount: 0.51 }], foam: 0.11, blend: 0.15 },
];
const el = document.getElementById("cafe-pour");
if (el) { el.innerHTML = ""; render(<CoffeePourMenu items={items} defaultValue="cappuccino" />, el); }
