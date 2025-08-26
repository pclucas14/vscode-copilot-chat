import pandas

# URL of the Titanic dataset (CSV format)
link = "https://gist.githubusercontent.com/chisingh/d004edf19fffe92331e153a39466d38c/raw/titanic.csv"

# Read the CSV file
df = pandas.read_csv(link)

# Calculate the median fare paid
median = df["Price"].median()
print("Median:", median)
